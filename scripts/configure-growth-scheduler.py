#!/usr/bin/env python3
"""Configure the selected reward reconciler with its existing environment service key."""
import json,subprocess,argparse
parser=argparse.ArgumentParser()
parser.add_argument("--environment", choices=["dev","prod"], required=True)
mode=parser.parse_args().environment
is_dev=mode=="dev"
PROJECT='contracts-470406'
REGION='europe-west1'
SERVICE='carrot-tickets-api-dev' if is_dev else 'carrot-tickets-api'
JOB=f'carrot-growth-wallet-{mode}-reconcile'
def command(*args):
    return subprocess.check_output(['gcloud','--configuration=deployer',*args],text=True).strip()
r=json.loads(command('run','services','describe',SERVICE,f'--region={REGION}',f'--project={PROJECT}','--format=json'))
env={e['name']:e for e in r['spec']['template']['spec']['containers'][0]['env']}
if env.get('NODE_ENV',{}).get('value')!=('development' if is_dev else 'production'):raise RuntimeError('Target service environment mismatch')
ref=env['SERVICE_KEY']['valueFrom']['secretKeyRef']
if not ref['name'].startswith('CARROT_DEV__' if is_dev else 'CARROT_PROD__'):raise RuntimeError('Service key environment mismatch')
key=command('secrets','versions','access',ref['key'],f"--secret={ref['name']}",f'--project={PROJECT}')
uri=r['status']['url']+'/internal/growth-wallet/reconcile'
existing=json.loads(command('scheduler','jobs','list',f'--location={REGION}',f'--project={PROJECT}','--format=json'))
row=next((j for j in existing if j['name'].endswith('/'+JOB)),None)
if row and row.get('httpTarget',{}).get('uri')!=uri:raise RuntimeError('Existing job points to an unexpected target')
operation='update' if row else 'create'
# Existing jobs use additive header updates; never replace unrelated headers.
headers_flag='--update-headers=' if row else '--headers='
args=['gcloud','--configuration=deployer','scheduler','jobs',operation,'http',JOB,f'--location={REGION}',f'--project={PROJECT}',f'--uri={uri}','--http-method=POST','--schedule=* * * * *','--time-zone=UTC','--attempt-deadline=120s','--max-retry-attempts=3','--min-backoff=15s','--max-backoff=60s',headers_flag+'x-service-key='+key+',x-user-id=growth-'+mode+'-reconciler,x-user-type=vendor','--quiet']
subprocess.run(args,check=True,stdout=subprocess.DEVNULL)
print(json.dumps({'job':JOB,'target':uri,'schedule':'every minute','usesExistingServiceKey':True,'environment':mode}))
