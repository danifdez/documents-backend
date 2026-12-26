import { Injectable, ExecutionContext } from '@nestjs/common';
import type { Socket } from 'socket.io';
import { AuthGuard } from '@nestjs/passport';
import { Reflector } from '@nestjs/core';
import { ConfigService } from '@nestjs/config';
import { IS_PUBLIC_KEY } from '../decorators/public.decorator';

@Injectable()
export class ConditionalAuthGuard extends AuthGuard('jwt') {
  constructor(
    private readonly reflector: Reflector,
    private readonly configService: ConfigService,
  ) {
    super();
  }

  getRequest(context: ExecutionContext) {
    if (context.getType() !== 'ws') return super.getRequest(context);
    // Passport expects HTTP headers. Socket.IO can supply its bearer token
    // separately. Keep the handshake intact for the gateway's per-event checks.
    const { handshake } = context.switchToWs().getClient<Socket>();
    const token: unknown = handshake.auth?.token;
    const authorization =
      typeof token === 'string'
        ? `Bearer ${token}`
        : handshake.headers.authorization;
    return { headers: { authorization } };
  }

  canActivate(context: ExecutionContext) {
    const authEnabled = this.configService.get('AUTH_ENABLED') === 'true';
    if (!authEnabled) return true;

    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) return true;

    return super.canActivate(context);
  }
}
