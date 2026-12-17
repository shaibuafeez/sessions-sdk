// Reads the published library back from mainnet. Signs nothing.
import { readFileSync } from 'node:fs';
import { Transaction } from '@mysten/sui/transactions';
import { bcs } from '@mysten/sui/bcs';
import { DEPLOYMENTS, defineApp } from '../dist/app.js';
const d = JSON.parse(readFileSync(new URL('../deployments/mainnet.json', import.meta.url), 'utf8'));
if (DEPLOYMENTS.mainnet.package !== d.package || DEPLOYMENTS.mainnet.registry !== d.registry || (DEPLOYMENTS.mainnet.publishedAt ?? d.package) !== (d.publishedAt ?? d.package)) throw new Error('SDK ids differ from the deployment record');
const app = defineApp({ package: d.package, module: 'session', coinType: '0x2::sui::SUI' });
const reg = await app.net.client.getObject({ objectId: d.registry, include: { json: true } });
console.log('registry type ok:', reg.object.type === `${d.package}::session::Registry`, '| shared:', JSON.stringify(reg.object.owner).includes('Shared'));
const tx = new Transaction(); tx.setSender('0x' + '1'.repeat(64));
tx.moveCall({ target: `${d.publishedAt ?? d.package}::session::sessions_of`, arguments: [tx.object(d.registry), tx.pure.address('0x' + '1'.repeat(64))] });
const r = await app.net.client.simulateTransaction({ transaction: tx, include: { commandResults: true } });
console.log('sessions_of answers on mainnet:', JSON.stringify(bcs.vector(bcs.Address).parse(r.commandResults[0].returnValues[0].bcs)));

const v = new Transaction(); v.setSender('0x' + '1'.repeat(64));
v.moveCall({ target: `${d.publishedAt ?? d.package}::session::version` });
v.moveCall({ target: `${d.publishedAt ?? d.package}::session::registry_floor`, arguments: [v.object(d.registry)] });
const vr = await app.net.client.simulateTransaction({ transaction: v, include: { commandResults: true } });
console.log('library version:', bcs.u64().parse(vr.commandResults[0].returnValues[0].bcs), '| registry floor:', bcs.u64().parse(vr.commandResults[1].returnValues[0].bcs));
