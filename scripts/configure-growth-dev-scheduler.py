#!/usr/bin/env python3
"""Configure only the dev reward reconciler using its existing service key."""
import json,subprocess
PROJECT='contracts-470406'
REGION='europe-west1'
SERVICE='carrot-tickets-api-dev'
JOB='carrot-growth-wallet-dev-reconcile'
def command(*args):
    return subprocess.check_output(['gcloud','--configuration=deployer',*args],text=True).strip()
r=json.loads(command('run','services','describe',SERVICE,f'--region={REGION}',f'--project={PROJECT}','--format=json'))
env={e['name']:e for e in r['spec']['template']['spec']['containers'][0]['env']}
if env.get('NODE_ENV',{}).get('value')!='development':raise RuntimeError('Target service is not dev')
ref=env['SERVICE_KEY']['valueFrom']['secretKeyRef']
if not ref['name'].startswith('CARROT_DEV__'):raise RuntimeError('Service key is not a dev-specific secret')
key=command('secrets','versions','access',ref['key'],f"--secret={ref['name']}",f'--project={PROJECT}')
uri=r['status']['url']+'/internal/growth-wallet/reconcile'
existing=json.loads(command('scheduler','jobs','list',f'--location={REGION}',f'--project={PROJECT}','--format=json'))
row=next((j for j in existing if j['name'].endswith('/'+JOB)),None)
if row and row.get('httpTarget',{}).get('uri')!=uri:raise RuntimeError('Existing job points to an unexpected target')
operation='update' if row else 'create'
# Existing jobs use additive header updates; never replace unrelated headers.
headers_flag='--update-headers=' if row else '--headers='
args=['gcloud','--configuration=deployer','scheduler','jobs',operation,'http',JOB,f'--location={REGION}',f'--project={PROJECT}',f'--uri={uri}','--http-method=POST','--schedule=* * * * *','--time-zone=UTC','--attempt-deadline=120s','--max-retry-attempts=3','--min-backoff=15s','--max-backoff=60s',headers_flag+'x-service-key='+key+',x-user-id=growth-dev-reconciler,x-user-type=vendor','--quiet']
subprocess.run(args,check=True,stdout=subprocess.DEVNULL)
print(json.dumps({'job':JOB,'target':uri,'schedule':'every minute','usesExistingDevServiceKey':True,'productionTouched':False}))
