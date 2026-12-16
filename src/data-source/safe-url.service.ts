import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { promises as dns } from 'node:dns';
import * as net from 'node:net';

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'metadata',
  'metadata.google.internal',
  'instance-data',
]);

@Injectable()
export class SafeUrlService {
  private readonly logger = new Logger(SafeUrlService.name);
  private readonly allowPrivateHosts: boolean;

  constructor(private readonly configService: ConfigService) {
    this.allowPrivateHosts =
      this.configService.get('DATA_SOURCE_ALLOW_PRIVATE_HOSTS') === 'true';
    if (this.allowPrivateHosts) {
      this.logger.warn(
        'DATA_SOURCE_ALLOW_PRIVATE_HOSTS=true — data source URLs may target private networks',
      );
    }
  }

  async assertSafe(rawUrl: string): Promise<URL> {
    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch {
      throw new BadRequestException('Invalid data source URL');
    }

    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new BadRequestException('Data source URL must use http or https');
    }

    if (this.allowPrivateHosts) return url;

    const hostname = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (this.isBlockedHostname(hostname)) {
      throw new BadRequestException(
        'Data source URL cannot target a private or metadata host',
      );
    }

    const family = net.isIP(hostname);
    let addresses: string[];
    if (family) {
      addresses = [hostname];
    } else {
      try {
        const resolved = await dns.lookup(hostname, {
          all: true,
          verbatim: true,
        });
        addresses = resolved.map((entry) => entry.address);
      } catch {
        throw new BadRequestException('Data source host could not be resolved');
      }
    }

    if (addresses.length === 0) {
      throw new BadRequestException('Data source host could not be resolved');
    }

    for (const address of addresses) {
      if (this.isPrivateAddress(address)) {
        throw new BadRequestException(
          'Data source URL cannot target a private or reserved address',
        );
      }
    }

    return url;
  }

  private isBlockedHostname(hostname: string): boolean {
    if (!hostname) return true;
    if (BLOCKED_HOSTNAMES.has(hostname)) return true;
    if (hostname.endsWith('.localhost')) return true;
    if (hostname.endsWith('.local')) return true;
    if (hostname.endsWith('.internal')) return true;
    return false;
  }

  private isPrivateAddress(address: string): boolean {
    if (net.isIPv4(address)) return this.isPrivateIPv4(address);
    if (net.isIPv6(address)) return this.isPrivateIPv6(address);
    return true;
  }

  private isPrivateIPv4(address: string): boolean {
    const octets = address.split('.').map(Number);
    if (octets.length !== 4 || octets.some((part) => !Number.isInteger(part))) {
      return true;
    }
    const [a, b, c] = octets;

    return this.isBlockedIPv4Prefix(a, b) || this.isBlockedIPv4Subnet(a, b, c);
  }

  private isBlockedIPv4Prefix(a: number, b: number): boolean {
    switch (a) {
      case 0:
      case 10:
      case 127:
        return true;
      case 100:
        return b >= 64 && b <= 127;
      case 169:
        return b === 254;
      case 172:
        return b >= 16 && b <= 31;
      default:
        return a >= 224;
    }
  }

  private isBlockedIPv4Subnet(a: number, b: number, c: number): boolean {
    switch (a) {
      case 192:
        return this.isBlockedIPv4Subnet192(b, c);
      case 198:
        return b === 18 || b === 19 || (b === 51 && c === 100);
      case 203:
        return b === 0 && c === 113;
      default:
        return false;
    }
  }

  private isBlockedIPv4Subnet192(b: number, c: number): boolean {
    return b === 168 || (b === 0 && (c === 0 || c === 2));
  }

  private isPrivateIPv6(address: string): boolean {
    const normalized = address.toLowerCase();
    if (normalized === '::' || normalized === '::1') return true;

    const embeddedIPv4 = this.extractEmbeddedIPv4(normalized);
    if (embeddedIPv4 !== null) return this.isPrivateIPv4(embeddedIPv4);

    // Private, link-local, multicast, documentation, NAT64 and discard prefixes.
    const privatePrefixes = [
      'fc',
      'fd',
      'fe8',
      'fe9',
      'fea',
      'feb',
      'ff',
      '2001:db8',
      '64:ff9b:',
      '100:',
    ];
    return privatePrefixes.some((prefix) => normalized.startsWith(prefix));
  }

  private extractEmbeddedIPv4(normalized: string): string | null {
    // IPv4-mapped (::ffff:a.b.c.d) and IPv4-compatible (::a.b.c.d) addresses inherit the IPv4 policy.
    const embedded = /^::(?:ffff:)?(\d+\.\d+\.\d+\.\d+)$/.exec(normalized);
    return embedded ? embedded[1] : null;
  }
}
