import type { JwtPayload } from '../../src/auth/auth.types';

/** Body returned by POST /auth/register (201). */
export interface RegisterResponse {
  id: string;
  email: string;
}

/** Body returned by POST /auth/login and POST /auth/refresh (200). */
export interface LoginResponse {
  access_token: string;
  refresh_token: string;
}

/** Body returned by GET /auth/me (200) — the decoded JWT payload. */
export type MeResponse = JwtPayload;

/** Error body produced by DomainExceptionFilter and ValidationExceptionFilter. */
export interface ErrorResponse {
  statusCode: number;
  error: string;
  message: string | string[];
}
