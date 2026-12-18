import { Inject, Injectable } from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import { CommonConstants } from '@credebl/common/common.constant';
import { NATSClient } from '@credebl/common/NATSClient';
import { EntitlementReader } from './activation-checks';

const READ_TIMEOUT_MS = 10_000;

/** The marketplace's own answer, the one its entitlement guard reads, so P5 does not infer it from a call succeeding. */
@Injectable()
export class MarketplaceEntitlementReader implements EntitlementReader {
  constructor(
    @Inject('NATS_CLIENT') private readonly proxy: ClientProxy,
    private readonly natsClient: NATSClient
  ) {}

  async features(orgId: string): Promise<Record<string, boolean>> {
    const answer = await this.withinTimeout(
      this.natsClient.send<{ features?: Record<string, boolean> }>(
        this.proxy,
        { cmd: CommonConstants.MARKETPLACE_GET_ENTITLEMENTS },
        { orgId }
      )
    );
    if (!answer?.features || 'object' !== typeof answer.features) {
      throw new Error('The marketplace answered without entitlements');
    }
    return answer.features;
  }

  private withinTimeout<T>(call: Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout;
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('The marketplace did not answer in time')), READ_TIMEOUT_MS);
    });
    return Promise.race([call, expired]).finally(() => clearTimeout(timer));
  }
}
