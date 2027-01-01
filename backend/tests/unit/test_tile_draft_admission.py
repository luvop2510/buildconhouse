"""The draft receipt path leaves the quotation fence to the route handler."""
import asyncio
from contextlib import asynccontextmanager

import pytest

from services import mutation_admission


@pytest.mark.parametrize("method,path,exclusive", [
    ("DELETE", "/api/quotations/client-draft/draft-key", False),
    ("DELETE", "/api/quotations/document-id", True),
    ("DELETE", "/api/customers/customer-id", True),
    ("POST", "/api/quotations", False),
    ("PATCH", "/api/quotations/document-id", False),
    ("PATCH", "/api/quotations/document-id/change-customer", True),
    ("POST", "/api/quotations/document-id/change-customer", False),
    ("DELETE", "/api/quotations/document-id/whatsapp-draft", False),
])
def test_admission_matches_tile_discard_and_preserves_other_routes(monkeypatch, method, path, exclusive):
    calls = []
    @asynccontextmanager
    async def admitted(database, *, exclusive=False, operation="unclassified", scope=None):
        calls.append(exclusive)
        yield
    monkeypatch.setattr(mutation_admission, "admission", admitted)
    async def app(scope, receive, send):
        calls.append("handled")
    asyncio.run(mutation_admission.MutationAdmissionMiddleware(app)(
        {"type": "http", "method": method, "path": path}, None, None,
    ))
    assert calls == [exclusive, "handled"]
