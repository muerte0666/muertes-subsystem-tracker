import importlib.util,json,pathlib,tempfile,unittest
root=pathlib.Path(__file__).resolve().parents[1]
spec=importlib.util.spec_from_file_location('package_schema',root/'tools/package.py');build=importlib.util.module_from_spec(spec);spec.loader.exec_module(build)
class ManifestSchemaTests(unittest.TestCase):
 def test_unsupported_templates_is_rejected(self):
  receipt=json.loads((root/'release-files.json').read_text())
  with tempfile.TemporaryDirectory() as tmp:
   target=pathlib.Path(tmp)
   for name in receipt['files']:
    dest=target/name;dest.parent.mkdir(parents=True,exist_ok=True);dest.write_bytes((root/name).read_bytes())
   m=json.loads((target/'module.json').read_bytes());m['templates']=[];data=json.dumps(m).encode();(target/'module.json').write_bytes(data);receipt['files']['module.json']=build.sha(data)
   with self.assertRaisesRegex(ValueError,'Unsupported top-level templates'):build.collect(target,receipt)
