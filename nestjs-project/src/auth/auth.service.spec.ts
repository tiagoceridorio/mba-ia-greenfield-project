import * as argon2 from 'argon2';
import * as crypto from 'crypto';
import { getRepositoryToken } from '@nestjs/typeorm';
import { JwtModule } from '@nestjs/jwt';
import { Test, type TestingModule } from '@nestjs/testing';
import type { DeepPartial, FindOneOptions, SelectQueryBuilder } from 'typeorm';
import authConfig from '../config/auth.config';
import {
  EmailAlreadyExistsException,
  EmailNotConfirmedException,
  InvalidCredentialsException,
  InvalidTokenException,
  TokenExpiredException,
  TokenReuseDetectedException,
} from '../common/exceptions/domain.exception';
import { MailService } from '../mail/mail.service';
import type { User } from '../users/entities/user.entity';
import { UsersService } from '../users/users.service';
import { AuthService } from './auth.service';
import { RefreshToken } from './entities/refresh-token.entity';
import {
  VerificationToken,
  VerificationTokenType,
} from './entities/verification-token.entity';

const mockAuthConfig = {
  jwtSecret: 'test-secret',
  jwtRefreshSecret: 'test-refresh-secret',
  jwtAccessExpiration: '15m',
  jwtRefreshExpiration: '7d',
  confirmationTokenExpirationHours: 1,
  passwordResetTokenExpirationHours: 1,
};

/**
 * Standalone, typed jest mocks for every collaborator of AuthService.
 * Keeping them as plain function properties (instead of reading them back
 * as methods from the injected service instances) keeps `mock.calls` typed
 * and avoids unbound-method references in assertions.
 */
function createMocks() {
  return {
    users: {
      findByEmail: jest.fn<Promise<User | null>, [string]>(),
      findByEmailWithChannel: jest.fn<Promise<User | null>, [string]>(),
      createUserWithChannel: jest.fn<Promise<User>, [string, string]>(),
      save: jest.fn<Promise<void>, [User]>().mockResolvedValue(undefined),
    },
    mail: {
      sendConfirmationEmail: jest
        .fn<Promise<void>, [string, string, string]>()
        .mockResolvedValue(undefined),
      sendPasswordResetEmail: jest
        .fn<Promise<void>, [string, string, string]>()
        .mockResolvedValue(undefined),
    },
    verificationTokenRepo: {
      create: jest.fn<VerificationToken, [DeepPartial<VerificationToken>]>(),
      save: jest
        .fn<Promise<VerificationToken>, [VerificationToken]>()
        .mockResolvedValue({} as VerificationToken),
      findOne: jest.fn<
        Promise<VerificationToken | null>,
        [FindOneOptions<VerificationToken>]
      >(),
      createQueryBuilder: jest.fn<SelectQueryBuilder<VerificationToken>, []>(),
    },
    refreshTokenRepo: {
      create: jest
        .fn<RefreshToken, [DeepPartial<RefreshToken>]>()
        .mockReturnValue({} as RefreshToken),
      save: jest
        .fn<Promise<RefreshToken>, [RefreshToken]>()
        .mockResolvedValue({} as RefreshToken),
      findOne: jest.fn<
        Promise<RefreshToken | null>,
        [FindOneOptions<RefreshToken>]
      >(),
      createQueryBuilder: jest.fn<SelectQueryBuilder<RefreshToken>, []>(),
    },
  };
}

type AuthServiceMocks = ReturnType<typeof createMocks>;

function buildTestModule(mocks: AuthServiceMocks): Promise<TestingModule> {
  return Test.createTestingModule({
    imports: [
      JwtModule.register({
        secret: 'test-secret',
        signOptions: { expiresIn: '15m' },
      }),
    ],
    providers: [
      AuthService,
      { provide: UsersService, useValue: mocks.users },
      { provide: MailService, useValue: mocks.mail },
      {
        provide: getRepositoryToken(VerificationToken),
        useValue: mocks.verificationTokenRepo,
      },
      {
        provide: getRepositoryToken(RefreshToken),
        useValue: mocks.refreshTokenRepo,
      },
      {
        provide: authConfig.KEY,
        useValue: mockAuthConfig,
      },
    ],
  }).compile();
}

describe('AuthService — register', () => {
  let authService: AuthService;
  let mocks: AuthServiceMocks;

  beforeEach(async () => {
    mocks = createMocks();
    const module = await buildTestModule(mocks);
    authService = module.get(AuthService);
  });

  it('throws EmailAlreadyExistsException when email is already registered', async () => {
    mocks.users.findByEmail.mockResolvedValue({
      id: 'u1',
      email: 'test@example.com',
    } as User);

    await expect(
      authService.register({
        email: 'test@example.com',
        password: 'password123',
      }),
    ).rejects.toThrow(EmailAlreadyExistsException);
  });

  it('hashes the password before creating the user', async () => {
    mocks.users.findByEmail.mockResolvedValue(null);
    mocks.users.createUserWithChannel.mockResolvedValue({
      id: 'u1',
      email: 'new@example.com',
      channel: { name: 'new' },
    } as User);
    mocks.verificationTokenRepo.create.mockReturnValue({} as VerificationToken);

    await authService.register({
      email: 'new@example.com',
      password: 'plaintext',
    });

    const [, hashedPassword] = mocks.users.createUserWithChannel.mock.calls[0];
    expect(hashedPassword).not.toBe('plaintext');
    expect(hashedPassword).toMatch(/^\$argon2/);
  });

  it('calls createUserWithChannel with the correct email', async () => {
    mocks.users.findByEmail.mockResolvedValue(null);
    mocks.users.createUserWithChannel.mockResolvedValue({
      id: 'u1',
      email: 'new@example.com',
      channel: { name: 'new' },
    } as User);
    mocks.verificationTokenRepo.create.mockReturnValue({} as VerificationToken);

    await authService.register({
      email: 'new@example.com',
      password: 'password123',
    });

    expect(mocks.users.createUserWithChannel).toHaveBeenCalledWith(
      'new@example.com',
      expect.any(String),
    );
  });

  it('stores a verification token with EMAIL_CONFIRMATION type', async () => {
    mocks.users.findByEmail.mockResolvedValue(null);
    mocks.users.createUserWithChannel.mockResolvedValue({
      id: 'u1',
      email: 'new@example.com',
      channel: { name: 'new' },
    } as User);
    const createdToken = {
      type: VerificationTokenType.EMAIL_CONFIRMATION,
    } as VerificationToken;
    mocks.verificationTokenRepo.create.mockReturnValue(createdToken);

    await authService.register({
      email: 'new@example.com',
      password: 'password123',
    });

    expect(mocks.verificationTokenRepo.create).toHaveBeenCalledWith(
      expect.objectContaining({
        type: VerificationTokenType.EMAIL_CONFIRMATION,
        user_id: 'u1',
      }),
    );
    expect(mocks.verificationTokenRepo.save).toHaveBeenCalledWith(createdToken);
  });

  it('sends a confirmation email with the raw token', async () => {
    mocks.users.findByEmail.mockResolvedValue(null);
    mocks.users.createUserWithChannel.mockResolvedValue({
      id: 'u1',
      email: 'new@example.com',
      channel: { name: 'mynick' },
    } as User);
    mocks.verificationTokenRepo.create.mockReturnValue({} as VerificationToken);

    await authService.register({
      email: 'new@example.com',
      password: 'password123',
    });

    expect(mocks.mail.sendConfirmationEmail).toHaveBeenCalledWith(
      'new@example.com',
      'mynick',
      expect.stringMatching(/^[a-f0-9]{64}$/),
    );
  });

  it('returns the user id and email', async () => {
    mocks.users.findByEmail.mockResolvedValue(null);
    mocks.users.createUserWithChannel.mockResolvedValue({
      id: 'u1',
      email: 'new@example.com',
      channel: { name: 'new' },
    } as User);
    mocks.verificationTokenRepo.create.mockReturnValue({} as VerificationToken);

    const result = await authService.register({
      email: 'new@example.com',
      password: 'password123',
    });

    expect(result).toEqual({ id: 'u1', email: 'new@example.com' });
  });
});

describe('AuthService — confirm', () => {
  let authService: AuthService;
  let mocks: AuthServiceMocks;

  beforeEach(async () => {
    mocks = createMocks();
    const module = await buildTestModule(mocks);
    authService = module.get(AuthService);
  });

  it('marks user as confirmed and token as used for a valid token', async () => {
    const rawToken = 'a'.repeat(64);
    const tokenHash = crypto
      .createHash('sha256')
      .update(rawToken)
      .digest('hex');
    const user = { id: 'u1', is_confirmed: false } as User;
    const record = {
      token_hash: tokenHash,
      type: VerificationTokenType.EMAIL_CONFIRMATION,
      used_at: null,
      expires_at: new Date(Date.now() + 60_000),
      user,
    } as VerificationToken;

    mocks.verificationTokenRepo.findOne.mockResolvedValue(record);

    await authService.confirm(rawToken);

    expect(record.used_at).toBeInstanceOf(Date);
    expect(user.is_confirmed).toBe(true);
    expect(mocks.verificationTokenRepo.save).toHaveBeenCalledWith(record);
    expect(mocks.users.save).toHaveBeenCalledWith(user);
  });

  it('throws InvalidTokenException when token is not found', async () => {
    mocks.verificationTokenRepo.findOne.mockResolvedValue(null);

    await expect(authService.confirm('nonexistent-token')).rejects.toThrow(
      InvalidTokenException,
    );
  });

  it('throws TokenExpiredException when token is expired', async () => {
    const rawToken = 'b'.repeat(64);
    const record = {
      token_hash: crypto.createHash('sha256').update(rawToken).digest('hex'),
      type: VerificationTokenType.EMAIL_CONFIRMATION,
      used_at: null,
      expires_at: new Date(Date.now() - 1000),
      user: { id: 'u1', is_confirmed: false },
    } as VerificationToken;

    mocks.verificationTokenRepo.findOne.mockResolvedValue(record);

    await expect(authService.confirm(rawToken)).rejects.toThrow(
      TokenExpiredException,
    );
  });
});

describe('AuthService — resendConfirmation', () => {
  let authService: AuthService;
  let mocks: AuthServiceMocks;

  beforeEach(async () => {
    mocks = createMocks();
    const module = await buildTestModule(mocks);
    authService = module.get(AuthService);
  });

  it('returns silently when email is not found', async () => {
    mocks.users.findByEmailWithChannel.mockResolvedValue(null);

    await expect(
      authService.resendConfirmation('unknown@example.com'),
    ).resolves.toBeUndefined();
    expect(mocks.mail.sendConfirmationEmail).not.toHaveBeenCalled();
  });

  it('returns silently when user is already confirmed', async () => {
    mocks.users.findByEmailWithChannel.mockResolvedValue({
      id: 'u1',
      is_confirmed: true,
      channel: { name: 'nick' },
    } as User);

    await expect(
      authService.resendConfirmation('confirmed@example.com'),
    ).resolves.toBeUndefined();
    expect(mocks.mail.sendConfirmationEmail).not.toHaveBeenCalled();
  });

  it('invalidates old tokens and sends a new confirmation email', async () => {
    const user = {
      id: 'u1',
      email: 'user@example.com',
      is_confirmed: false,
      channel: { name: 'nick' },
    } as User;
    mocks.users.findByEmailWithChannel.mockResolvedValue(user);

    const qbMock = {
      update: jest.fn().mockReturnThis(),
      set: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      execute: jest.fn().mockResolvedValue(undefined),
    };
    mocks.verificationTokenRepo.createQueryBuilder.mockReturnValue(
      qbMock as unknown as SelectQueryBuilder<VerificationToken>,
    );
    mocks.verificationTokenRepo.create.mockReturnValue({} as VerificationToken);

    await authService.resendConfirmation('user@example.com');

    expect(qbMock.execute).toHaveBeenCalled();
    expect(mocks.verificationTokenRepo.create).toHaveBeenCalledWith(
      expect.objectContaining({
        type: VerificationTokenType.EMAIL_CONFIRMATION,
        user_id: 'u1',
      }),
    );
    expect(mocks.mail.sendConfirmationEmail).toHaveBeenCalledWith(
      'user@example.com',
      'nick',
      expect.any(String),
    );
  });
});

describe('AuthService — login', () => {
  let authService: AuthService;
  let mocks: AuthServiceMocks;
  let hashedTestPassword: string;

  beforeAll(async () => {
    hashedTestPassword = await argon2.hash('correctpassword');
  });

  beforeEach(async () => {
    mocks = createMocks();
    const module = await buildTestModule(mocks);
    authService = module.get(AuthService);
  });

  it('throws InvalidCredentialsException when email is not found', async () => {
    mocks.users.findByEmail.mockResolvedValue(null);

    await expect(
      authService.login({
        email: 'nobody@example.com',
        password: 'password123',
      }),
    ).rejects.toThrow(InvalidCredentialsException);
  });

  it('throws InvalidCredentialsException when password is wrong', async () => {
    mocks.users.findByEmail.mockResolvedValue({
      id: 'u1',
      email: 'user@example.com',
      password: hashedTestPassword,
      is_confirmed: true,
    } as User);

    await expect(
      authService.login({
        email: 'user@example.com',
        password: 'wrongpassword',
      }),
    ).rejects.toThrow(InvalidCredentialsException);
  });

  it('throws EmailNotConfirmedException when user is not confirmed', async () => {
    mocks.users.findByEmail.mockResolvedValue({
      id: 'u1',
      email: 'user@example.com',
      password: hashedTestPassword,
      is_confirmed: false,
    } as User);

    await expect(
      authService.login({
        email: 'user@example.com',
        password: 'correctpassword',
      }),
    ).rejects.toThrow(EmailNotConfirmedException);
  });

  it('returns access_token and refresh_token on valid credentials', async () => {
    mocks.users.findByEmail.mockResolvedValue({
      id: 'u1',
      email: 'user@example.com',
      password: hashedTestPassword,
      is_confirmed: true,
    } as User);

    const result = await authService.login({
      email: 'user@example.com',
      password: 'correctpassword',
    });

    expect(result.access_token).toBeDefined();
    expect(result.refresh_token).toBeDefined();
    expect(typeof result.access_token).toBe('string');
    expect(typeof result.refresh_token).toBe('string');
    expect(mocks.refreshTokenRepo.save).toHaveBeenCalled();
  });
});

describe('AuthService — refresh', () => {
  let authService: AuthService;
  let mocks: AuthServiceMocks;

  const mockUser = { id: 'u1', email: 'user@example.com' } as User;
  const rawToken = 'a'.repeat(64);
  const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');

  beforeEach(async () => {
    mocks = createMocks();
    const module = await buildTestModule(mocks);
    authService = module.get(AuthService);
  });

  it('throws InvalidTokenException when token is not found', async () => {
    mocks.refreshTokenRepo.findOne.mockResolvedValue(null);

    await expect(authService.refresh(rawToken)).rejects.toThrow(
      InvalidTokenException,
    );
  });

  it('throws TokenExpiredException when token is expired', async () => {
    const record = {
      token_hash: tokenHash,
      family: 'family-uuid',
      user_id: 'u1',
      user: mockUser,
      expires_at: new Date(Date.now() - 1000),
      revoked_at: null,
    } as RefreshToken;
    mocks.refreshTokenRepo.findOne.mockResolvedValue(record);

    await expect(authService.refresh(rawToken)).rejects.toThrow(
      TokenExpiredException,
    );
  });

  it('rotates token: revokes old, persists new, returns both tokens', async () => {
    const record = {
      token_hash: tokenHash,
      family: 'family-uuid',
      user_id: 'u1',
      user: mockUser,
      expires_at: new Date(Date.now() + 60_000),
      revoked_at: null,
    } as RefreshToken;
    mocks.refreshTokenRepo.findOne.mockResolvedValue(record);
    mocks.refreshTokenRepo.create.mockReturnValue({} as RefreshToken);

    const result = await authService.refresh(rawToken);

    expect(record.revoked_at).toBeInstanceOf(Date);
    expect(mocks.refreshTokenRepo.save).toHaveBeenCalledWith(record);
    expect(mocks.refreshTokenRepo.create).toHaveBeenCalledWith(
      expect.objectContaining({ family: 'family-uuid', user_id: 'u1' }),
    );
    expect(result.access_token).toBeDefined();
    expect(result.refresh_token).toBeDefined();
    expect(result.refresh_token).not.toBe(rawToken);
  });

  it('returns new access token without revoking family when reuse is within grace period', async () => {
    const revokedAt = new Date(Date.now() - 5_000);
    const record = {
      token_hash: tokenHash,
      family: 'family-uuid',
      user_id: 'u1',
      user: mockUser,
      expires_at: new Date(Date.now() + 60_000),
      revoked_at: revokedAt,
    } as RefreshToken;
    mocks.refreshTokenRepo.findOne.mockResolvedValue(record);

    const result = await authService.refresh(rawToken);

    expect(result.access_token).toBeDefined();
    expect(result.refresh_token).toBe(rawToken);
    expect(mocks.refreshTokenRepo.createQueryBuilder).not.toHaveBeenCalled();
  });

  it('revokes entire family and throws TokenReuseDetectedException beyond grace period', async () => {
    const revokedAt = new Date(Date.now() - 15_000);
    const record = {
      token_hash: tokenHash,
      family: 'family-uuid',
      user_id: 'u1',
      user: mockUser,
      expires_at: new Date(Date.now() + 60_000),
      revoked_at: revokedAt,
    } as RefreshToken;
    mocks.refreshTokenRepo.findOne.mockResolvedValue(record);

    const qbMock = {
      update: jest.fn().mockReturnThis(),
      set: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      execute: jest.fn().mockResolvedValue(undefined),
    };
    mocks.refreshTokenRepo.createQueryBuilder.mockReturnValue(
      qbMock as unknown as SelectQueryBuilder<RefreshToken>,
    );

    await expect(authService.refresh(rawToken)).rejects.toThrow(
      TokenReuseDetectedException,
    );

    expect(qbMock.execute).toHaveBeenCalled();
    expect(qbMock.where).toHaveBeenCalledWith('family = :family', {
      family: 'family-uuid',
    });
  });
});

describe('AuthService — logout', () => {
  let authService: AuthService;
  let mocks: AuthServiceMocks;

  beforeEach(async () => {
    mocks = createMocks();
    const module = await buildTestModule(mocks);
    authService = module.get(AuthService);
  });

  it('revokes all active refresh tokens for the user', async () => {
    const qbMock = {
      update: jest.fn().mockReturnThis(),
      set: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      execute: jest.fn().mockResolvedValue(undefined),
    };
    mocks.refreshTokenRepo.createQueryBuilder.mockReturnValue(
      qbMock as unknown as SelectQueryBuilder<RefreshToken>,
    );

    await authService.logout('user-id-123');

    expect(qbMock.set).toHaveBeenCalledWith({
      revoked_at: expect.any(Date) as unknown,
    });
    expect(qbMock.where).toHaveBeenCalledWith('user_id = :userId', {
      userId: 'user-id-123',
    });
    expect(qbMock.andWhere).toHaveBeenCalledWith('revoked_at IS NULL');
    expect(qbMock.execute).toHaveBeenCalled();
  });
});

describe('AuthService — forgotPassword', () => {
  let authService: AuthService;
  let mocks: AuthServiceMocks;

  beforeEach(async () => {
    mocks = createMocks();
    const module = await buildTestModule(mocks);
    authService = module.get(AuthService);
  });

  it('returns silently when email is not registered', async () => {
    mocks.users.findByEmailWithChannel.mockResolvedValue(null);

    await expect(
      authService.forgotPassword('unknown@example.com'),
    ).resolves.toBeUndefined();
    expect(mocks.mail.sendPasswordResetEmail).not.toHaveBeenCalled();
  });

  it('invalidates previous reset tokens and sends a reset email', async () => {
    const user = {
      id: 'u1',
      email: 'user@example.com',
      channel: { name: 'nick' },
    } as User;
    mocks.users.findByEmailWithChannel.mockResolvedValue(user);

    const qbMock = {
      update: jest.fn().mockReturnThis(),
      set: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      execute: jest.fn().mockResolvedValue(undefined),
    };
    mocks.verificationTokenRepo.createQueryBuilder.mockReturnValue(
      qbMock as unknown as SelectQueryBuilder<VerificationToken>,
    );
    mocks.verificationTokenRepo.create.mockReturnValue({} as VerificationToken);

    await authService.forgotPassword('user@example.com');

    expect(qbMock.execute).toHaveBeenCalled();
    expect(qbMock.andWhere).toHaveBeenCalledWith('type = :type', {
      type: VerificationTokenType.PASSWORD_RESET,
    });
    expect(mocks.verificationTokenRepo.create).toHaveBeenCalledWith(
      expect.objectContaining({
        type: VerificationTokenType.PASSWORD_RESET,
        user_id: 'u1',
      }),
    );
    expect(mocks.mail.sendPasswordResetEmail).toHaveBeenCalledWith(
      'user@example.com',
      'nick',
      expect.stringMatching(/^[a-f0-9]{64}$/),
    );
  });
});

describe('AuthService — resetPassword', () => {
  let authService: AuthService;
  let mocks: AuthServiceMocks;

  beforeEach(async () => {
    mocks = createMocks();
    const module = await buildTestModule(mocks);
    authService = module.get(AuthService);
  });

  it('throws InvalidTokenException when token is not found', async () => {
    mocks.verificationTokenRepo.findOne.mockResolvedValue(null);

    await expect(
      authService.resetPassword('badtoken', 'newpassword'),
    ).rejects.toThrow(InvalidTokenException);
  });

  it('throws TokenExpiredException when token is expired', async () => {
    const rawToken = 'c'.repeat(64);
    const record = {
      token_hash: crypto.createHash('sha256').update(rawToken).digest('hex'),
      type: VerificationTokenType.PASSWORD_RESET,
      used_at: null,
      expires_at: new Date(Date.now() - 1000),
      user: { id: 'u1', password: 'oldhash' },
    } as VerificationToken;
    mocks.verificationTokenRepo.findOne.mockResolvedValue(record);

    await expect(
      authService.resetPassword(rawToken, 'newpassword'),
    ).rejects.toThrow(TokenExpiredException);
  });

  it('hashes the new password, marks token used, and revokes refresh tokens', async () => {
    const rawToken = 'd'.repeat(64);
    const user = { id: 'u1', password: 'oldhash' } as User;
    const record = {
      token_hash: crypto.createHash('sha256').update(rawToken).digest('hex'),
      type: VerificationTokenType.PASSWORD_RESET,
      used_at: null,
      expires_at: new Date(Date.now() + 60_000),
      user,
    } as VerificationToken;
    mocks.verificationTokenRepo.findOne.mockResolvedValue(record);

    const qbMock = {
      update: jest.fn().mockReturnThis(),
      set: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      execute: jest.fn().mockResolvedValue(undefined),
    };
    mocks.refreshTokenRepo.createQueryBuilder.mockReturnValue(
      qbMock as unknown as SelectQueryBuilder<RefreshToken>,
    );

    await authService.resetPassword(rawToken, 'newplaintext');

    expect(record.used_at).toBeInstanceOf(Date);
    expect(user.password).not.toBe('oldhash');
    expect(user.password).toMatch(/^\$argon2/);
    expect(mocks.verificationTokenRepo.save).toHaveBeenCalledWith(record);
    expect(mocks.users.save).toHaveBeenCalledWith(user);
    expect(qbMock.where).toHaveBeenCalledWith('user_id = :userId', {
      userId: 'u1',
    });
    expect(qbMock.execute).toHaveBeenCalled();
  });
});
