"""Validate the explicit payload inventory and build one unpublished free ZIP."""
import argparse,hashlib,io,json,pathlib,re,shutil,subprocess,zipfile
ROOT=pathlib.Path(__file__).resolve().parents[1]
def sha(data):return hashlib.sha256(data).hexdigest()
def collect(root,receipt):
 payload={}
 for name,expected in receipt['files'].items():
  rel=pathlib.PurePosixPath(name)
  if rel.is_absolute() or '..' in rel.parts or ':' in name or '\\' in name or any(x.startswith('.') or x in {'tests','tools','node_modules'} for x in rel.parts):raise ValueError('Unsafe payload entry')
  path=root.joinpath(*rel.parts)
  if not path.resolve().is_relative_to(root.resolve()) or any(p.is_symlink() or p.is_junction() for p in [path,*path.parents] if p.is_relative_to(root)) or not path.is_file():raise ValueError('Missing or linked payload entry: '+name)
  data=path.read_bytes()
  if sha(data)!=expected:raise ValueError('Payload hash mismatch: '+name)
  payload[name]=data
 m=json.loads(payload['module.json'].decode('utf-8-sig'))
 if 'templates' in m:raise ValueError('Unsupported top-level templates manifest field; load templates in runtime code')
 if m.get('id')!=receipt['product'] or m.get('version')!=receipt['version']:raise ValueError('Version/identity mismatch')
 if str(m.get('compatibility',{}).get('minimum','')).split('.')[0]!='14' or str(m.get('compatibility',{}).get('maximum',''))!='14':raise ValueError('Foundry v14 only required')
 repo='https://github.com/'+receipt['repository']
 expected={'url':repo,'manifest':'https://raw.githubusercontent.com/'+receipt['repository']+'/main/manifest.json','download':repo+'/releases/download/v'+receipt['version']+'/'+receipt['product']+'-'+receipt['version']+'.zip'}
 if any(m.get(k)!=v for k,v in expected.items()):raise ValueError('Unexpected delivery metadata')
 for ref in m.get('scripts',[])+m.get('esmodules',[])+m.get('styles',[])+m.get('templates',[])+[x['path'] for x in m.get('languages',[])]:
  if ref not in payload:raise ValueError('Missing manifest reference: '+ref)
 for name,data in payload.items():
  if name.endswith('.json'):json.loads(data.decode('utf-8-sig'))
  if re.search(rb'-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|github_pat_[A-Za-z0-9_]{30,}|sb_secret_[A-Za-z0-9_-]{20,}|ghp_[A-Za-z0-9]{30,}',data):raise ValueError('Potential credential in '+name)
 return payload

def package(product,payload):
 buffer=io.BytesIO()
 with zipfile.ZipFile(buffer,'w',zipfile.ZIP_DEFLATED,compresslevel=9) as z:
  for name,data in sorted(payload.items()):
   info=zipfile.ZipInfo(product+'/'+name,(2026,11,30,0,0,0));info.create_system=0;info.compress_type=zipfile.ZIP_DEFLATED;info.external_attr=0o100644<<16;z.writestr(info,data)
 binary=buffer.getvalue()
 with zipfile.ZipFile(io.BytesIO(binary)) as z:
  if z.testzip() is not None or len(z.namelist())!=len(payload):raise ValueError('ZIP validation failed')
  if any(z.read(product+'/'+n)!=b for n,b in payload.items()):raise ValueError('ZIP payload differs')
 return binary

def verify_archive(binary,product,payload):
 with zipfile.ZipFile(io.BytesIO(binary)) as z:
  names=[product+'/'+n for n in payload]
  if len(z.namelist())!=len(names) or set(z.namelist())!=set(names) or z.testzip() is not None:raise ValueError('Archive inventory/CRC mismatch')
  if any((entry.external_attr>>16)&0o170000!=0o100000 for entry in z.infolist()):raise ValueError('Archive contains a non-file entry')
  if any(z.read(product+'/'+n)!=data for n,data in payload.items()):raise ValueError('Archive differs from validated payload')

def main():
 parser=argparse.ArgumentParser(description=__doc__);parser.add_argument('--out',default='dist');args=parser.parse_args()
 receipt=json.loads((ROOT/'release-files.json').read_text());payload=collect(ROOT,receipt)
 node=shutil.which('node')
 if not node:raise ValueError('Node.js required for syntax checks')
 for name,data in payload.items():
  if name.endswith(('.js','.mjs')):subprocess.run([node,'--input-type=module','--check'],input=data,check=True,capture_output=True)
 name=receipt['product']+'-'+receipt['version']+'.zip'
 canonical=ROOT/'release-artifacts'/name
 if canonical.is_symlink():raise ValueError('Linked canonical archive')
 binary=canonical.read_bytes() if canonical.is_file() else package(receipt['product'],payload)
 verify_archive(binary,receipt['product'],payload)
 if sha(binary)!=receipt['zip_sha256']:raise ValueError('ZIP differs from canonical staged artifact')
 output=(ROOT/args.out).resolve()
 if not output.is_relative_to(ROOT.resolve()):raise ValueError('Output outside checkout')
 output.mkdir(parents=True,exist_ok=True);name=receipt['product']+'-'+receipt['version']+'.zip'
 artifacts={name:binary,name+'.sha256':(sha(binary)+'  '+name+'\n').encode(),'module.json':payload['module.json']}
 for label,data in artifacts.items():
  dest=output/label
  if dest.exists() and (dest.is_symlink() or dest.read_bytes()!=data):raise ValueError('Existing output differs')
 for label,data in artifacts.items():
  dest=output/label
  if not dest.exists():
   with dest.open('xb') as f:f.write(data)
 print('Validated canonical candidate '+name+' '+sha(binary))
if __name__=='__main__':main()
