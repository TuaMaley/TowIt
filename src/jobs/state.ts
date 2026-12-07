import { ConflictException, NotFoundException } from '@nestjs/common';
import { Db, Queryable } from '../db/db.service';

export type JobStatus =
  | 'awaiting_payment' | 'searching' | 'needs_ops' | 'assigned' | 'on_site'
  | 'in_progress' | 'towing' | 'completed' | 'cancelled';

/** Allowed moves between job stages. Anything else is refused. */
export const TRANSITIONS: Record<JobStatus, JobStatus[]> = {
  awaiting_payment: ['searching', 'cancelled'],
  searching: ['assigned', 'needs_ops', 'cancelled'],
  needs_ops: ['assigned', 'searching', 'cancelled'],
  assigned: ['on_site', 'searching', 'cancelled'],
  on_site: ['in_progress', 'cancelled'],
  in_progress: ['towing', 'completed'],
  towing: ['completed'],
  completed: [],
  cancelled: [],
};

/** Stages where a provider is busy with this job. */
export const ACTIVE_FOR_PROVIDER: JobStatus[] = ['assigned', 'on_site', 'in_progress', 'towing'];

/** Locks the job row for the rest of the transaction. */
export async function lockJob(db: Db, c: Queryable, jobId: string) {
  const job = await db.one('SELECT * FROM jobs WHERE id=$1 FOR UPDATE', [jobId], c);
  if (!job) throw new NotFoundException('Job not found');
  return job;
}

/** Moves a job to a new stage and records the event. Call inside a transaction after lockJob. */
export async function transition(
  db: Db, c: Queryable, job: { id: string; status: JobStatus }, to: JobStatus,
  event: string, actorId: string | null, data: Record<string, unknown> = {}, extraSet = '', extraParams: unknown[] = [],
) {
  if (!TRANSITIONS[job.status].includes(to)) {
    throw new ConflictException(`Job is ${job.status}; cannot move to ${to}`);
  }
  const set = extraSet ? `, ${extraSet}` : '';
  await db.query(`UPDATE jobs SET status=$2, updated_at=now()${set} WHERE id=$1`, [job.id, to, ...extraParams], c);
  await db.query(
    'INSERT INTO job_events (job_id, from_status, to_status, event, actor_id, data) VALUES ($1,$2,$3,$4,$5,$6)',
    [job.id, job.status, to, event, actorId, data], c,
  );
  job.status = to;
}

/** Records something that happened without a stage change (photo, change order, rating). */
export async function logEvent(db: Db, c: Queryable, jobId: string, event: string, actorId: string | null, data: Record<string, unknown> = {}) {
  await db.query('INSERT INTO job_events (job_id, event, actor_id, data) VALUES ($1,$2,$3,$4)', [jobId, event, actorId, data], c);
}
