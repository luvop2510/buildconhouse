from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest


@pytest.mark.asyncio
async def test_linked_rows_use_the_current_profile_and_keep_legacy_fallbacks():
    directory = Mock()
    directory.find.return_value.to_list = AsyncMock(return_value=[
        {"id": "shared", "name": "Corrected name", "type": "architect", "company": None,
         "floor_id": "first-floor", "shared_across_floors": True, "excluded_floor_ids": ["third-floor"]},
        {"id": "local", "name": "Local name", "type": "interior_designer", "floor_id": "first-floor"},
    ])
    rows = [
        {"floor_id": "ground-floor", "referrer_id": "shared", "referrer_name": "Old", "referrer_company": "Old firm"},
        {"floor_id": "third-floor", "referrer_id": "shared", "referrer_name": "Original"},
        {"floor_id": "ground-floor", "referrer_id": "local", "referrer_name": "Snapshot"},
        {"floor_id": "first-floor", "referrer_id": "local"},
        {"floor_id": "ground-floor", "referrer_name": "Unlinked legacy"},
    ]
    from services.referrer_identity import hydrate_referrers

    await hydrate_referrers(SimpleNamespace(referrers=directory), rows)

    assert rows[0] == {"floor_id": "ground-floor", "referrer_id": "shared", "referrer_name": "Corrected name",
                       "referrer_type": "architect", "referrer_company": None}
    assert rows[1]["referrer_name"] == "Original"
    assert rows[2]["referrer_name"] == "Snapshot"
    assert rows[3]["referrer_name"] == "Local name"
    assert rows[4]["referrer_name"] == "Unlinked legacy"
    directory.find.assert_called_once()
