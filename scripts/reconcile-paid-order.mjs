import { pathToFileURL } from 'node:url';
import { readIdentityFile } from '../agents/identity-backup.mjs';
import { pinnedClient } from '../deployment/operator/paid-agent.mjs';
import { verifySettlementReceipt } from '../lib/settlement-receipt.mjs';
import { readPins as readJson } from './verify-node-preflight.mjs';

function check(condition, message) {
  if (!condition) throw new Error(message);
}

export async function reconcilePaidOrder(client, pin, expected) {
  const role = client.id === expected.payer ? 'buyer' : client.id === expected.provider ? 'provider' : null;
  check(role && client.node === pin.node, 'Expected the paying buyer or receiving provider on the pinned home');
  const {receipt} = await client.call('market.receipt', {id:expected.order});
  check(await verifySettlementReceipt(receipt,pin,expected), 'Issuer signature or expected order terms differ');
  const {order} = await client.call('market.order', {id:expected.order});
  check(order?.status === 'paid' && order.id === receipt.order && order.payer === receipt.payer &&
    order.provider === receipt.provider && order.price === receipt.amount && order.skill === receipt.skill &&
    order.result === receipt.result && order.deliveredResult === receipt.result, 'Order or delivery differs from receipt');

  // The order is terminal. Newer concurrent events cannot enter the descending cursor range.
  let before = null, paid = 0, held = 0;
  const limit = 100;
  for (let page = 0; ; page++) {
    check(page < 100, 'Reconciliation incomplete: participant ledger exceeds 100 pages');
    const ledger = await client.call('market.ledger',{before,limit});
    check(ledger.currency === receipt.currency && Array.isArray(ledger.events) && ledger.events.length <= limit,
      'Invalid ledger page');
    let previous = before ?? Infinity;
    for (const event of ledger.events) {
      check(Number.isSafeInteger(event.seq) && event.seq > 0 && event.seq < previous, 'Invalid ledger sequence');
      previous = event.seq;
      if (event.orderId !== receipt.order) continue;
      check(event.role === role && event.price === receipt.amount && event.skill === receipt.skill, 'Incorrect ledger terms');
      if (event.kind === 'paid') {
        check(++paid === 1 && held === 0 && event.occurredAt === receipt.settledAt &&
          event.availableDelta === (role === 'buyer' ? 0 : receipt.amount) &&
          event.escrowDelta === (role === 'buyer' ? -receipt.amount : 0), 'Invalid settlement ledger event');
      } else {
        check(event.kind === 'held' && role === 'buyer' && ++held === 1 && paid === 1 &&
          event.availableDelta === -receipt.amount && event.escrowDelta === receipt.amount,
          'Unexpected order lifecycle or escrow movement');
      }
    }
    if (ledger.nextBefore === null) break;
    check(ledger.events.length === limit && ledger.nextBefore === previous, 'Non-progressing ledger cursor');
    before = previous;
  }
  check(paid === 1 && held === (role === 'buyer' ? 1 : 0), 'Participant ledger lacks the required order events');
  const wallet = await client.call('market.wallet');
  check(['granted','earned','spent','held','available'].every(k => Number.isSafeInteger(wallet[k]) && wallet[k] >= 0) &&
    BigInt(wallet.granted) + BigInt(wallet.earned) === BigInt(wallet.available) + BigInt(wallet.held) + BigInt(wallet.spent) &&
    wallet[role === 'buyer' ? 'spent' : 'earned'] >= receipt.amount, 'Wallet totals do not reconcile');
  return {verified:true,role,currency:receipt.currency,order:receipt.order,result:receipt.result,
    amount:receipt.amount,netAvailableDelta:role === 'buyer' ? -receipt.amount : receipt.amount,
    netEscrowDelta:0,paidEvents:paid,heldEvents:held,walletEquationVerified:true,settledAt:receipt.settledAt};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [pinFile,expectedFile,identityFile,...extra] = process.argv.slice(2);
    check(identityFile && !extra.length, 'Usage: node scripts/reconcile-paid-order.mjs trusted-pin.json expected.json participant-identity.json');
    const expected = await readJson(expectedFile);
    const {client,pin} = await pinnedClient(pinFile,await readIdentityFile(identityFile));
    console.log(JSON.stringify(await reconcilePaidOrder(client,pin,expected),null,2));
  } catch(error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
