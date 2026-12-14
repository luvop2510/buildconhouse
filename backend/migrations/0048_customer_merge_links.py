"""Index explicit duplicate links for existing canonical customer reads."""
from importlib import import_module

_create_index_tolerant = import_module("migrations.0003_add_user_sessions_indexes")._create_index_tolerant


async def up(db):
    await _create_index_tolerant(db.customers, "merged_into_customer_id", name="customers_merged_into_lookup")
