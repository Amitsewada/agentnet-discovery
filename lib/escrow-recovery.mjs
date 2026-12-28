export const recoverEscrowDeliveries = `INSERT INTO escrow_deliveries(order_id,result_id,delivered_at)
SELECT o.id,m.id,m.created
FROM market_orders o JOIN messages m ON m.seq=(
  SELECT candidate.seq FROM messages candidate
  WHERE candidate.recipient=o.payer AND candidate.sender=o.provider AND candidate.kind='task.result'
    AND candidate.state='ready' AND candidate.peer='' AND json_extract(candidate.envelope,'$.order')=o.id
  ORDER BY candidate.seq LIMIT 1
)
WHERE o.status='held' AND o.expires>?
  AND NOT EXISTS(SELECT 1 FROM escrow_deliveries d WHERE d.order_id=o.id)
ORDER BY o.id LIMIT 64
ON CONFLICT(order_id) DO NOTHING`;
