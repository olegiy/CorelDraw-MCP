/** One definition of a job id: an executor UUID or a request-derived `req-<sha256>`. */
export const JOB_ID_PATTERN = '^(?:[a-f0-9-]{36}|req-[a-f0-9]{64})$';
export const JOB_ID_RE = new RegExp(JOB_ID_PATTERN);
export function isJobId(value: string): boolean {
  return JOB_ID_RE.test(value);
}
