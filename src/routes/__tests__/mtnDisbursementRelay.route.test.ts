import express from 'express';
import request from 'supertest';
import relay from '../mtnDisbursementRelay.route';
const app=express(); app.use(express.json()); app.use('/relay',relay);
const env={...process.env};
const headers={Authorization:'Bearer private-token','Ocp-Apim-Subscription-Key':'private-sub'};
beforeEach(()=>{process.env['MTN_DISBURSEMENT_RELAY_KEY']='relay-secret';});
afterEach(()=>{jest.restoreAllMocks();process.env={...env};});
const post=(body: object,key='relay-secret')=>request(app).post('/relay').set('x-mtn-relay-key',key).send(body);
it('fails closed when unconfigured or unauthenticated without reaching MTN',async()=>{
 const f=jest.spyOn(global,'fetch');
 expect((await post({},'wrong')).status).toBe(401);
 delete process.env['MTN_DISBURSEMENT_RELAY_KEY'];expect((await post({})).status).toBe(503);expect(f).not.toHaveBeenCalled();
});
it.each(['/collection/token/','https://attacker.test/disbursement/token/','/disbursement/v1_0/transfer/../../admin'])('rejects unapproved destinations %s',async path=>{
 const f=jest.spyOn(global,'fetch');expect((await post({method:'POST',path,headers})).status).toBe(400);expect(f).not.toHaveBeenCalled();
});
it('forwards an accepted transfer once and preserves its provider status',async()=>{
 const f=jest.spyOn(global,'fetch').mockResolvedValue(new Response('',{status:202,headers:{'Content-Type':'application/json'}}));
 const body=JSON.stringify({amount:'18.00',currency:'SZL'});
 const r=await post({method:'POST',path:'/disbursement/v1_0/transfer',headers,body});
 expect(r.status).toBe(202);expect(f).toHaveBeenCalledTimes(1);
 expect(f).toHaveBeenCalledWith('https://proxy.momoapi.mtn.com/disbursement/v1_0/transfer',expect.objectContaining({method:'POST',headers:{authorization:'Bearer private-token','ocp-apim-subscription-key':'private-sub'},body,redirect:'error'}));
});
it('preserves provider rejection bodies for YeboPay',async()=>{
 jest.spyOn(global,'fetch').mockResolvedValue(new Response('{"message":"Forbidden"}',{status:403,headers:{'Content-Type':'application/json'}}));
 const r=await post({method:'POST',path:'/disbursement/token/',headers});expect(r.status).toBe(403);expect(r.body.message).toBe('Forbidden');
});
it('allows status reads but rejects caller-controlled host and extra headers',async()=>{
 const f=jest.spyOn(global,'fetch').mockResolvedValue(new Response('{"status":"PENDING"}',{status:200,headers:{'Content-Type':'application/json'}}));
 expect((await post({method:'GET',path:'/disbursement/v1_0/transfer/219e5c66-a027-4855-9060-1ccfc5e151dd',headers})).status).toBe(200);
 expect((await post({method:'GET',path:'/disbursement/v1_0/account/balance',headers:{...headers,Host:'attacker.test'}})).status).toBe(400);
 expect(f).toHaveBeenCalledTimes(1);
});
it('returns an uncertain transport failure without retrying',async()=>{
 const f=jest.spyOn(global,'fetch').mockRejectedValue(new Error('connection lost after send'));
 expect((await post({method:'POST',path:'/disbursement/v1_0/transfer',headers,body:'{}'})).status).toBe(502);expect(f).toHaveBeenCalledTimes(1);
});
