import { randomUUID } from 'node:crypto';

// A dedicated quote lane must not wait for the full dispatch import. Claim
// with compare-and-swap so this lane and the existing SQL worker cannot both
// execute the same task. The normal worker still provides recovery on restart.
export async function claimHandoffTask(db, now = Date.now()) {
  const stamp = new Date(now).toISOString();
  const eligible = `and(state.in.(pending,failed),next_attempt_at.lte.${stamp}),and(state.eq.running,lease_until.lt.${stamp})`;
  const { data: candidates, error } = await db.from('integration_tasks')
    .select('id,business_id,state,attempts,lease_token,lease_until,next_attempt_at')
    .eq('kind', 'handoff').lt('attempts', 12).or(eligible)
    .order('attempts').order('created_at').limit(10);
  if (error) throw error;
  for (const task of candidates || []) {
    // Also check locally, making eligibility explicit and avoiding malformed
    // timestamps ever turning into an immediate retry.
    const due = task.state === 'running'
      ? Date.parse(task.lease_until) < now
      : ['pending', 'failed'].includes(task.state) && Date.parse(task.next_attempt_at) <= now;
    if (!due || !(task.attempts < 12)) continue;
    let claim = db.from('integration_tasks').update({ state: 'running',
      attempts: task.attempts + 1, lease_token: randomUUID(),
      lease_until: new Date(now + 300000).toISOString() })
      .eq('id', task.id).eq('business_id', task.business_id).eq('kind', 'handoff')
      .eq('state', task.state).eq('attempts', task.attempts).or(eligible);
    claim = task.lease_token ? claim.eq('lease_token', task.lease_token) : claim.is('lease_token', null);
    // A dispatch/worker lease renewal between select and claim must win.
    claim = task.lease_until ? claim.eq('lease_until', task.lease_until) : claim.is('lease_until', null);
    const { data, error: claimError } = await claim.select('*');
    if (claimError) throw claimError;
    if (data?.length) return data;
  }
  return [];
}
