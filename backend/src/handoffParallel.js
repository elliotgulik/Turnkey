// Independent handoff lanes may overlap, but a failed lane must not release
// the worker while another lane is still writing remote records.
export async function completeHandoffLanes(lanes) {
  const results = await Promise.allSettled(lanes.map(lane => Promise.resolve().then(lane)));
  const failed = results.find(result => result.status === 'rejected');
  if (failed) throw failed.reason;
  return results.map(result => result.value);
}
