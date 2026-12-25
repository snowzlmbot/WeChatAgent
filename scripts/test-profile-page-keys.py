"""Synthetic profile-keys.json cases; never reads a real account or database."""
import base64
import json
import pathlib
import sys
import tempfile
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent.parent
                       / 'components' / 'weflow-cli' / 'scripts'))
import nt_decrypt as nt

BINDING = 'wxid_example_c1dd'
OTHER = 'wxid_other_fdc5'


def page_key_b64(fill=7):
    return base64.b64encode(bytes([fill]) * 32).decode('ascii')


class ProfilePageKeys(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = pathlib.Path(self.temp.name)
        self.keys_file = self.root / 'profile-keys.json'
        profile = self.root / 'xwechat_files'
        self.own_db = profile / BINDING / 'db_storage'
        self.other_db = profile / OTHER / 'db_storage'

    def write_keys(self, binding=BINDING, databases=None):
        payload = {
            'schemaVersion': 1,
            'accountBinding': binding,
            'databases': databases if databases is not None else [
                {'relativePath': 'contact/contact.db', 'rawPageKeyBase64': page_key_b64(1)},
                {'relativePath': 'message/message_0.db', 'rawPageKeyBase64': page_key_b64(2)},
                {'relativePath': 'message/media_0.db', 'rawPageKeyBase64': page_key_b64(3)},
            ],
        }
        self.keys_file.write_text(json.dumps(payload), encoding='utf-8')

    def test_keys_are_only_loaded_for_the_bound_account(self):
        self.write_keys()
        self.assertEqual(nt.profile_key_binding(str(self.keys_file)), BINDING)
        self.assertEqual(len(nt.load_profile_page_keys(str(self.keys_file), BINDING)), 3)
        # A keys file derived for one account never feeds another account's reader.
        self.assertEqual(nt.load_profile_page_keys(str(self.keys_file), OTHER), {})
        # Explicit None means inspection only, not a production read path.
        self.assertEqual(len(nt.load_profile_page_keys(str(self.keys_file))), 3)

    def test_a_same_named_database_under_another_account_never_matches(self):
        self.write_keys()
        keys = nt.load_profile_page_keys(str(self.keys_file), BINDING)
        own = nt.page_key_for(keys, str(self.own_db / 'contact' / 'contact.db'), BINDING)
        self.assertEqual(own, base64.b64decode(page_key_b64(1)).hex())
        self.assertEqual(nt.page_key_for(keys, str(self.other_db / 'contact' / 'contact.db'), BINDING), '')
        self.assertEqual(nt.page_key_for(keys, str(self.own_db / 'contact' / 'contact.db'), OTHER), '')
        self.assertEqual(nt.page_key_for(nt.load_profile_page_keys(str(self.keys_file), OTHER),
                                         str(self.other_db / 'contact' / 'contact.db'), OTHER), '')

    def test_shard_lookup_prefers_the_full_relative_path(self):
        self.write_keys()
        keys = nt.load_profile_page_keys(str(self.keys_file), BINDING)
        self.assertEqual(nt.page_key_for(keys, str(self.own_db / 'message' / 'message_0.db'), BINDING),
                         base64.b64decode(page_key_b64(2)).hex())
        self.assertEqual(nt.page_key_for(keys, str(self.own_db / 'message' / 'media_0.db'), BINDING),
                         base64.b64decode(page_key_b64(3)).hex())
        self.assertEqual(nt.page_key_for(keys, str(self.own_db / 'message' / 'message_1.db'), BINDING), '')

    def test_missing_or_malformed_keys_leave_the_passphrase_path_in_charge(self):
        self.assertEqual(nt.load_profile_page_keys(str(self.keys_file), BINDING), {})
        self.assertEqual(nt.profile_key_binding(str(self.keys_file)), '')
        self.keys_file.write_text('not json', encoding='utf-8')
        self.assertEqual(nt.load_profile_page_keys(str(self.keys_file), BINDING), {})
        self.keys_file.write_text('[1,2,3]', encoding='utf-8')
        self.assertEqual(nt.load_profile_page_keys(str(self.keys_file), BINDING), {})
        self.write_keys(databases=[{'relativePath': 'contact/contact.db', 'rawPageKeyBase64': 'short'}])
        self.assertEqual(nt.load_profile_page_keys(str(self.keys_file), BINDING), {})


if __name__ == '__main__':
    unittest.main()
