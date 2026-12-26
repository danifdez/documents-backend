import { ExecutionContext } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { ConditionalAuthGuard } from '../../../../src/auth/guards/conditional-auth.guard';

describe('ConditionalAuthGuard transport credentials', () => {
  const guard = new ConditionalAuthGuard(new Reflector(), new ConfigService());

  it('passes HTTP requests to Passport unchanged', () => {
    const request = { headers: { authorization: 'Bearer http' } };
    const context = {
      getType: () => 'http',
      switchToHttp: () => ({ getRequest: () => request }),
    } as unknown as ExecutionContext;
    expect(guard.getRequest(context)).toBe(request);
  });

  it.each([
    ['socket', 'Bearer header', 'Bearer socket'],
    [undefined, 'Bearer header', 'Bearer header'],
    [undefined, undefined, undefined],
  ])(
    'adapts socket credentials without mutating the handshake',
    (token, authorization, expected) => {
      const handshake = { auth: { token }, headers: { authorization } };
      const context = {
        getType: () => 'ws',
        switchToWs: () => ({ getClient: () => ({ handshake }) }),
      } as unknown as ExecutionContext;
      expect(guard.getRequest(context).headers.authorization).toBe(expected);
      expect(handshake.headers.authorization).toBe(authorization);
    },
  );
});
