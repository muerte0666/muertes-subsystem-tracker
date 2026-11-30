import importlib.util,json,pathlib,tempfile,unittest
spec=importlib.util.spec_from_file_location('free_package',pathlib.Path(__file__).parents[1]/'tools/package.py');build=importlib.util.module_from_spec(spec);spec.loader.exec_module(build)
class FreePackageTests(unittest.TestCase):
 def fixture(self,root):
  m={'id':'muertes-test','version':'14.0.1','compatibility':{'minimum':'14','maximum':'14'},'url':'https://github.com/muerte0666/muertes-test','manifest':'https://raw.githubusercontent.com/muerte0666/muertes-test/main/manifest.json','download':'https://github.com/muerte0666/muertes-test/releases/download/v14.0.1/muertes-test-14.0.1.zip'}
  data=json.dumps(m).encode();(root/'module.json').write_bytes(data);return {'product':'muertes-test','version':'14.0.1','repository':'muerte0666/muertes-test','files':{'module.json':build.sha(data)}}
 def test_hash_tampering_is_rejected(self):
  with tempfile.TemporaryDirectory() as tmp:
   root=pathlib.Path(tmp);r=self.fixture(root);(root/'module.json').write_bytes(b'changed')
   with self.assertRaises(ValueError):build.collect(root,r)
 def test_escaping_inventory_is_rejected(self):
  with tempfile.TemporaryDirectory() as tmp:
   root=pathlib.Path(tmp);r=self.fixture(root);r['files']['../secret']=build.sha(b'x')
   with self.assertRaises(ValueError):build.collect(root,r)
 def test_unlisted_files_never_enter_archive(self):
  with tempfile.TemporaryDirectory() as tmp:
   root=pathlib.Path(tmp);r=self.fixture(root);(root/'private-note.txt').write_bytes(b'not a module asset');payload=build.collect(root,r);self.assertEqual(set(payload),{'module.json'});self.assertEqual(build.package(r['product'],payload),build.package(r['product'],payload))
 def test_unowned_delivery_target_is_rejected(self):
  with tempfile.TemporaryDirectory() as tmp:
   root=pathlib.Path(tmp);r=self.fixture(root);m=json.loads((root/'module.json').read_bytes());m['download']='https://untrusted.invalid/file';data=json.dumps(m).encode();(root/'module.json').write_bytes(data);r['files']['module.json']=build.sha(data)
   with self.assertRaises(ValueError):build.collect(root,r)
 def test_archive_cannot_substitute_other_payload_or_extra_entries(self):
  original={'module.json':b'{}'};binary=build.package('muertes-test',original);build.verify_archive(binary,'muertes-test',original)
  with self.assertRaises(ValueError):build.verify_archive(binary,'muertes-test',{'module.json':b'changed'})
  with self.assertRaises(ValueError):build.verify_archive(binary,'muertes-test',{'module.json':b'{}','extra.txt':b'x'})
if __name__=='__main__':unittest.main()
