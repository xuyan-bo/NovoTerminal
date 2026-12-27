import { api, unwrap } from '@/src/api';
import { refresh } from '@/src/store/sync';

export async function createCredential(payload) {
  unwrap(await api.createCredential(payload));
  await refresh();
}

export async function updateCredential(cid, payload) {
  unwrap(await api.updateCredential(cid, payload));
  await refresh();
}

export async function deleteCredential(cid) {
  unwrap(await api.deleteCredential(cid));
  await refresh();
}

export async function reorderCredential(payload) {
  unwrap(await api.reorderCredential(payload));
  await refresh();
}
