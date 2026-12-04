export class EnrollmentProblem extends Error {
  constructor(
    readonly status: 400 | 401 | 403 | 404 | 409 | 413 | 416 | 429 | 503,
    readonly reason: string,
    message: string,
  ) {
    super(message);
  }
}
