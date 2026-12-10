"""Safe, bounded loading of server-owned images for PDF rendering.

PDF generation is synchronous, so this module deliberately exposes a
thread-safe synchronous API.  Its executor, connection pool and cache are
process-wide: a burst of quotation requests cannot create a new set of
network workers for each PDF.
"""
from __future__ import annotations

from base64 import b64decode
from binascii import Error as Base64Error
from collections import OrderedDict
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
from dataclasses import dataclass
import ipaddress
import os
import re
import socket
from threading import BoundedSemaphore, Event, Lock
from time import monotonic
from typing import Callable, Iterable
from urllib.parse import urljoin, urlparse

import httpx

MAX_IMAGE_BYTES = 8 * 1024 * 1024
MAX_CACHE_BYTES = 32 * 1024 * 1024
MAX_IMAGE_PIXELS = 20_000_000
MAX_IMAGE_DIMENSION = 8_000
MAX_REDIRECTS = 3
CACHE_TTL_SECONDS = 15 * 60
MAX_CONCURRENT_FETCHES = 6
MAX_CONCURRENT_HOST_FETCHES = 3
CIRCUIT_FAILURE_THRESHOLD = 3
CIRCUIT_RECOVERY_SECONDS = 30
SLOW_FETCH_SECONDS = 5
FETCH_SLOT_WAIT_SECONDS = 0.05
FETCH_STREAM_BUDGET_SECONDS = 8
ALLOWED_IMAGE_MIME_TYPES = {"image/jpeg", "image/png", "image/webp"}


@dataclass
class _CacheEntry:
    data: bytes
    expires_at: float


class ImageDependencyUnavailable(Exception):
    """A transport failure or overloaded storage service, not a missing image."""


@dataclass
class _HostCircuit:
    active: int = 0
    failures: int = 0
    open_until: float = 0.0
    probing: bool = False
    generation: int = 0


_host_circuits: dict[str, _HostCircuit] = {}
_circuit_lock = Lock()


def _admit_host(host: str) -> tuple[_HostCircuit, int] | None:
    with _circuit_lock:
        state = _host_circuits.setdefault(host, _HostCircuit())
        # Preserve healthy prefetch throughput; reserve capacity for other
        # hosts as soon as this dependency shows a failure or slow response.
        limit = MAX_CONCURRENT_HOST_FETCHES if state.failures else MAX_CONCURRENT_FETCHES
        if state.active >= limit or state.probing or state.open_until > monotonic():
            return None
        if state.open_until:
            state.probing = True
        state.active += 1
        return state, state.generation


def _finish_host(state: _HostCircuit, generation: int, failed: bool | None) -> None:
    with _circuit_lock:
        state.active -= 1
        # A late response from before the trip cannot close a newer circuit.
        if generation != state.generation:
            return
        probe = state.probing
        state.probing = False
        if failed is None:  # Capacity was unavailable; no dependency result.
            return
        state.failures = state.failures + 1 if failed else 0
        if failed and (probe or state.failures >= CIRCUIT_FAILURE_THRESHOLD):
            state.open_until = monotonic() + CIRCUIT_RECOVERY_SECONDS
            state.generation += 1
        elif probe:
            state.open_until = 0.0
            state.generation += 1


_cache: OrderedDict[str, _CacheEntry] = OrderedDict()
_cache_bytes = 0
_cache_lock = Lock()
_fetch_slots = BoundedSemaphore(MAX_CONCURRENT_FETCHES)
_executor = ThreadPoolExecutor(max_workers=MAX_CONCURRENT_FETCHES, thread_name_prefix="pdf-image")
_prefetch_slots = BoundedSemaphore(MAX_CONCURRENT_FETCHES * 2)
_client = httpx.Client(timeout=httpx.Timeout(connect=2.0, read=5.0, write=5.0, pool=2.0), follow_redirects=False)
_metrics = {"requests": 0, "cache_hits": 0, "failures": 0, "image_bytes": 0, "queue_ms": 0.0, "duration_ms": 0.0, "circuit_rejections": 0, "capacity_rejections": 0}
_metrics_lock = Lock()


def _allowed_hosts() -> set[str]:
    """Return configured storage/CDN hosts without importing application settings.

    Use the configured public origins for current and historical product media.
    PDF_IMAGE_ALLOWED_HOSTS remains available for additional approved CDNs.
    """
    hosts: set[str] = set()
    origins = (os.environ.get("R2_PUBLIC_URL", ""), os.environ.get("SUPABASE_URL", ""))
    for raw in (*origins, *os.environ.get("PDF_IMAGE_ALLOWED_HOSTS", "").split(",")):
        candidate = raw.strip()
        if not candidate:
            continue
        parsed = urlparse(candidate if "://" in candidate else f"https://{candidate}")
        if parsed.hostname:
            hosts.add(parsed.hostname.lower().rstrip("."))
    return hosts


def _is_public_address(address: str) -> bool:
    try:
        return ipaddress.ip_address(address).is_global
    except ValueError:
        return False


def validate_image_url(url: str, *, allowed_hosts: set[str] | None = None, resolver=socket.getaddrinfo) -> bool:
    """Accept only configured HTTPS hosts resolving solely to public IPs."""
    parsed = urlparse(url)
    host = (parsed.hostname or "").lower().rstrip(".")
    if parsed.scheme != "https" or not host or parsed.username or parsed.password:
        return False
    if host not in (allowed_hosts if allowed_hosts is not None else _allowed_hosts()):
        return False
    try:
        records = resolver(host, parsed.port or 443, type=socket.SOCK_STREAM)
    except (OSError, ValueError):
        return False
    addresses = {record[4][0] for record in records}
    return bool(addresses) and all(_is_public_address(address) for address in addresses)


def _cache_get(url: str) -> bytes | None:
    now = monotonic()
    with _cache_lock:
        entry = _cache.get(url)
        if entry is None:
            return None
        if entry.expires_at <= now:
            _cache.pop(url)
            global _cache_bytes
            _cache_bytes -= len(entry.data)
            return None
        _cache.move_to_end(url)
        return entry.data


def _cache_put(url: str, data: bytes) -> None:
    global _cache_bytes
    if len(data) > MAX_CACHE_BYTES:
        return
    with _cache_lock:
        previous = _cache.pop(url, None)
        if previous:
            _cache_bytes -= len(previous.data)
        _cache[url] = _CacheEntry(data=data, expires_at=monotonic() + CACHE_TTL_SECONDS)
        _cache_bytes += len(data)
        while _cache and _cache_bytes > MAX_CACHE_BYTES:
            _, evicted = _cache.popitem(last=False)
            _cache_bytes -= len(evicted.data)


def _valid_image(data: bytes, content_type: str) -> bool:
    if content_type.split(";", 1)[0].strip().lower() not in ALLOWED_IMAGE_MIME_TYPES:
        return False
    try:
        from PIL import Image as PILImage
        with PILImage.open(__import__("io").BytesIO(data)) as image:
            if (image.format or "").upper() == "GIF" or getattr(image, "n_frames", 1) != 1:
                return False
            width, height = image.size
            if width > MAX_IMAGE_DIMENSION or height > MAX_IMAGE_DIMENSION or width * height > MAX_IMAGE_PIXELS:
                return False
            image.verify()
        return True
    except Exception:
        return False


def embedded_image_bytes(reference: str) -> bytes | None:
    """Decode old catalogue raster data URLs under the PDF image-size limits."""
    header, _, encoded = reference.partition(",")
    mime = header.removeprefix("data:").removesuffix(";base64").lower()
    if not header.endswith(";base64") or mime not in ALLOWED_IMAGE_MIME_TYPES:
        return None
    if len(encoded) > 4 * ((MAX_IMAGE_BYTES + 2) // 3):
        return None
    try:
        data = b64decode(encoded, validate=True)
    except (Base64Error, ValueError):
        return None
    return data if len(data) <= MAX_IMAGE_BYTES and _valid_image(data, mime) else None


def _catalogue_image_read_url(url: str) -> str | None:
    origin = os.environ.get("R2_PUBLIC_URL", "").rstrip("/")
    if os.environ.get("MEDIA_STORAGE_DRIVER") != "r2" or not origin or not url.startswith(origin + "/"):
        return None
    key = url.removeprefix(origin + "/")
    match = re.fullmatch(r"catalogue-management/([0-9a-f]{2})/([0-9a-f]{64})\.(?:jpg|png|webp)", key)
    if not match or not match[2].startswith(match[1]):
        return None
    from media_storage.factory import get_media_storage

    return get_media_storage().catalogue_image_read_url(key)


def _fetch_uncached(url: str) -> bytes | None:
    current = url
    deadline = monotonic() + FETCH_STREAM_BUDGET_SECONDS
    for _ in range(MAX_REDIRECTS + 1):
        if monotonic() >= deadline:
            raise ImageDependencyUnavailable()
        if not validate_image_url(current):
            return None
        # A cold or slow public edge must not lose an imported product photo.
        # The signed URL is generated only for our own content-addressed objects.
        direct_url = _catalogue_image_read_url(current)
        try:
            with _client.stream("GET", direct_url or current, headers={"Accept": "image/jpeg,image/png,image/webp"}) as response:
                if response.is_redirect:
                    if direct_url:
                        raise ImageDependencyUnavailable()
                    location = response.headers.get("location")
                    if not location:
                        return None
                    current = urljoin(current, location)
                    continue
                if response.status_code != 200:
                    if response.status_code == 429 or response.status_code >= 500:
                        raise ImageDependencyUnavailable()
                    return None
                declared_size = response.headers.get("content-length")
                if declared_size and int(declared_size) > MAX_IMAGE_BYTES:
                    return None
                chunks: list[bytes] = []
                total = 0
                for chunk in response.iter_bytes():
                    # A peer sending occasional bytes must not keep a worker
                    # forever by repeatedly satisfying the socket read timeout.
                    if monotonic() >= deadline:
                        raise ImageDependencyUnavailable()
                    total += len(chunk)
                    if total > MAX_IMAGE_BYTES:
                        return None
                    chunks.append(chunk)
                data = b"".join(chunks)
                if not data or not _valid_image(data, response.headers.get("content-type", "")):
                    return None
                return data
        except (httpx.HTTPError, OSError) as error:
            raise ImageDependencyUnavailable() from error
        except ValueError:
            return None
    return None


def remote_image_bytes(url: str) -> bytes | None:
    """Fetch one eligible image with TTL/byte-aware caching and metrics."""
    started = monotonic()
    cached = _cache_get(url)
    with _metrics_lock:
        _metrics["requests"] += 1
    if cached is not None:
        with _metrics_lock:
            _metrics["cache_hits"] += 1
            _metrics["duration_ms"] += (monotonic() - started) * 1000
        return cached
    host = (urlparse(url).hostname or "").lower().rstrip(".")
    # Only configured hosts can allocate state; DNS/redirect safety checks
    # still run inside the fetch, after the breaker fast-fail path.
    if host not in _allowed_hosts():
        return None
    admission = _admit_host(host)
    if admission is None:
        with _metrics_lock:
            _metrics["circuit_rejections"] += 1
        return None
    state, generation = admission
    failed = None
    data = None
    queued = monotonic()
    try:
        # Both prefetch and direct cold lookups use bounded admission. An
        # overloaded optional image service must not queue PDF request threads.
        if not _fetch_slots.acquire(timeout=FETCH_SLOT_WAIT_SECONDS):
            with _metrics_lock:
                _metrics["capacity_rejections"] += 1
            return None
        try:
            with _metrics_lock:
                _metrics["queue_ms"] += (monotonic() - queued) * 1000
            fetched_at = monotonic()
            try:
                data = _fetch_uncached(url)
                failed = monotonic() - fetched_at >= SLOW_FETCH_SECONDS
            except ImageDependencyUnavailable:
                failed = True
        finally:
            _fetch_slots.release()
    finally:
        _finish_host(state, generation, failed)
    with _metrics_lock:
        _metrics["duration_ms"] += (monotonic() - started) * 1000
        if data is None:
            _metrics["failures"] += 1
        else:
            _metrics["image_bytes"] += len(data)
    if data is not None:
        _cache_put(url, data)
    return data


def prefetch_urls(
    urls: Iterable[str], fetch: Callable[[str], bytes | None] = remote_image_bytes, *,
    workers: int = MAX_CONCURRENT_FETCHES, timeout: float = 8.0,
    prepare: Callable[[bytes], bytes | None] | None = None,
) -> dict[str, bytes | None]:
    """Capture available images with bounded queues and a per-document deadline."""
    results: dict[str, bytes | None] = {}
    deadline = monotonic() + max(0.1, timeout)
    remaining = []
    for url in dict.fromkeys(urls):
        if fetch is remote_image_bytes:
            cached = _cache_get(url)
            try:
                host = (urlparse(url).hostname or "").lower().rstrip(".")
            except ValueError:
                # Malformed optional media must retain the missing-image
                # placeholder instead of aborting the document before dispatch.
                results[url] = None
                continue
            with _circuit_lock:
                state = _host_circuits.get(host)
                unavailable = bool(state and (state.probing or state.open_until > monotonic()))
            if cached is not None or unavailable:
                # These outcomes need no worker. A separate stalled dependency
                # must not hide cached photos or delay an already-open circuit.
                data = cached
                if prepare and data is not None:
                    data = prepare(data) if monotonic() < deadline else None
                results[url] = data
                with _metrics_lock:
                    _metrics["requests"] += 1
                    _metrics["cache_hits" if cached is not None else "circuit_rejections"] += 1
                continue
        remaining.append(url)
    pending = set()
    iterator = iter(remaining)
    exhausted = False
    closed = Event()

    def run(url: str) -> None:
        if not closed.is_set() and monotonic() < deadline:
            data = fetch(url)
            if prepare and data is not None and not closed.is_set():
                data = prepare(data)
            if not closed.is_set():
                results[url] = data

    try:
        while not exhausted or pending:
            # Submit only runnable work. A semaphore inside an executor worker
            # parks threads that another document could use for healthy images.
            while not exhausted and len(pending) < max(1, min(workers, MAX_CONCURRENT_FETCHES)):
                url = next(iterator, None)
                if url is None or monotonic() >= deadline:
                    exhausted = True
                    break
                if not _prefetch_slots.acquire(blocking=False):
                    with _metrics_lock:
                        _metrics["capacity_rejections"] += 1
                    exhausted = True
                    break
                try:
                    future = _executor.submit(run, url)
                except Exception:
                    _prefetch_slots.release()
                    raise
                future.add_done_callback(lambda _future: _prefetch_slots.release())
                pending.add(future)
            if not pending:
                break
            done, pending = wait(pending, timeout=max(0, deadline - monotonic()), return_when=FIRST_COMPLETED)
            if not done:
                break
    finally:
        # Canceled Futures remain in ThreadPoolExecutor's queue until a worker
        # dequeues them. Retain admission until each queued wrapper actually
        # finishes, and skip expired work there, so repeated timeouts cannot
        # accumulate canceled work items behind stalled network calls.
        closed.set()
    # Running fetches may warm the global cache later. This document receives
    # a stable snapshot and never waits for them after its deadline.
    return dict(results)


def image_loader_metrics() -> dict[str, float | int]:
    """Return PII-free counters suitable for structured PDF instrumentation."""
    with _metrics_lock, _cache_lock:
        return {**_metrics, "cache_entries": len(_cache), "cache_bytes": _cache_bytes, "max_concurrency": MAX_CONCURRENT_FETCHES}
