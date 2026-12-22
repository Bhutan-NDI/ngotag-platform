import { Inject, Injectable } from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import { NATSClient } from '@credebl/common/NATSClient';
import { DESIGNATION_COMMANDS as CMD } from 'apps/organization/src/designations/designations.commands';

/** Forwards to the organisation service, which decides every rule against its own records. */
@Injectable()
export class DesignationsService {
  constructor(
    @Inject('NATS_CLIENT') private readonly proxy: ClientProxy,
    private readonly nats: NATSClient
  ) {}

  list(userId: string, orgId: string): Promise<unknown> {
    return this.nats.sendNatsMessage(this.proxy, CMD.listForOrganisation, { userId, orgId });
  }

  read(userId: string, orgId: string, designationId: string): Promise<unknown> {
    return this.nats.sendNatsMessage(this.proxy, CMD.readForOrganisation, { userId, orgId, designationId });
  }

  accept(userId: string, orgId: string, designationId: string): Promise<unknown> {
    return this.nats.sendNatsMessage(this.proxy, CMD.accept, { userId, orgId, designationId });
  }

  decline(userId: string, orgId: string, designationId: string, reason: string): Promise<unknown> {
    return this.nats.sendNatsMessage(this.proxy, CMD.decline, { userId, orgId, designationId, reason });
  }
}
