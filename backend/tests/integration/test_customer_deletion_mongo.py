"""Run-owned loopback replica: actual transactions and HTTP write admission."""
import asyncio
import os
from uuid import uuid4
import httpx
import pytest
from fastapi import FastAPI, HTTPException
from motor.motor_asyncio import AsyncIOMotorClient
from services.mutation_admission import MutationAdmissionMiddleware, admission


def test_concurrent_save_makes_customer_ineligible_for_deletion(monkeypatch):
    uri = os.environ.get('DELETION_TEST_MONGO_URL')
    if uri != 'mongodb://127.0.0.1:28124':
        pytest.skip('Explicit run-owned local replica required')
    assert os.environ.get('PYTHON_DOTENV_DISABLED') == '1'
    async def scenario():
        import db
        from models import UserPublic
        from routes import customer_routes
        client = AsyncIOMotorClient(uri, serverSelectionTimeoutMS=3000)
        name = 'forge_deletion_qa_' + uuid4().hex
        database = client[name]
        monkeypatch.setattr(db, 'db', database)
        monkeypatch.setattr(customer_routes, 'db', database)
        customer = {'id':'target','name':'Synthetic target','phone':'9000000000','floor_id':'first-floor'}
        await database.customers.insert_many([customer,{'id':'survivor','name':'Keep','floor_id':'first-floor'}])
        entered, release = asyncio.Event(), asyncio.Event()
        app = FastAPI()
        app.add_middleware(MutationAdmissionMiddleware)
        owner = UserPublic(id='owner', email='owner@qa.invalid', full_name='Synthetic owner',
                           role='owner', active_floor_id='first-floor', floor_ids=[])
        await database.users.insert_one({'id': owner.id, 'role': owner.role, 'active': True, 'floor_ids': []})
        app.dependency_overrides[customer_routes.get_current_user] = lambda: owner.model_copy()
        app.include_router(customer_routes.router, prefix='/api')
        @app.post('/api/quotations')
        async def save():
            if not await database.customers.find_one({'id':'target'}): raise HTTPException(404)
            entered.set()
            await release.wait()
            await database.quotations.insert_one({'id':'new','customer_id':'target','floor_id':'first-floor','status':'draft'})
            await database.activity_events.insert_one({'id':'log','customer_id':'target'})
            return {'ok':True}
        try:
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app),base_url='http://qa') as http:
                preview = await http.get('/api/customers/target/deletion-preview')
                assert preview.status_code == 200, preview.text
                before = preview.json()
                saving = asyncio.create_task(http.post('/api/quotations'))
                await asyncio.wait_for(entered.wait(),3)
                blocked = await http.delete('/api/customers/target',params={'confirmation':before['confirmation']})
                assert blocked.status_code == 409
                assert await database.customers.count_documents({'id':'target'}) == 1
                release.set()
                assert (await saving).status_code == 200
                stale = await http.delete('/api/customers/target',params={'confirmation':before['confirmation']})
                assert stale.status_code == 409
                fresh = (await http.get('/api/customers/target/deletion-preview')).json()
                deleted = await http.delete('/api/customers/target',params={'confirmation':fresh['confirmation']})
                assert fresh['has_business_history'] is True
                assert deleted.status_code == 409, deleted.text
                assert await database.quotations.count_documents({'customer_id':'target'}) == 1
                assert await database.activity_events.count_documents({'customer_id':'target'}) == 1
                assert await database.customers.count_documents({'id':'target'}) == 1
                other = (await http.get('/api/customers/survivor/deletion-preview')).json()
                assert other['has_business_history'] is False
                removed = await http.delete('/api/customers/survivor', params={'confirmation':other['confirmation']})
                assert removed.status_code == 200, removed.text
                assert await database.customers.count_documents({'id':'survivor'}) == 0
                async with admission(database, exclusive=True):
                    with pytest.raises(HTTPException):
                        async with admission(database): pass
                async with admission(database): pass
        finally:
            release.set()
            await client.drop_database(name)
            client.close()
    asyncio.run(scenario())
