import { Inject, Injectable } from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import { NATSClient } from '@credebl/common/NATSClient';
import { DESIGNATION_COMMANDS as CMD } from 'apps/organization/src/designations/designations.commands';
import { ListDesignationsQueryDto, ProposeDesignationDto } from './dtos/designation.dto';

/** Forwards to the organisation service. Only the user's id is sent; it reads the rest itself (S2, S3). */
@Injectable()
export class DesignationsService {
  constructor(
    @Inject('NATS_CLIENT') private readonly proxy: ClientProxy,
    private readonly nats: NATSClient
  ) {}

  propose(userId: string, proposal: ProposeDesignationDto): Promise<unknown> {
    const { orgId, officialEmail, legalBasis, scope } = proposal;
    return this.nats.sendNatsMessage(this.proxy, CMD.propose, {
      userId,
      proposal: { orgId, officialEmail, legalBasis, scope }
    });
  }

  approve(userId: string, designationId: string): Promise<unknown> {
    return this.nats.sendNatsMessage(this.proxy, CMD.approve, { userId, designationId });
  }

  refuse(userId: string, designationId: string, reason: string): Promise<unknown> {
    return this.nats.sendNatsMessage(this.proxy, CMD.refuse, { userId, designationId, reason });
  }

  requestInformation(userId: string, designationId: string, question: string): Promise<unknown> {
    return this.nats.sendNatsMessage(this.proxy, CMD.requestInformation, { userId, designationId, question });
  }

  respondToInformationRequest(userId: string, designationId: string, answer: string): Promise<unknown> {
    return this.nats.sendNatsMessage(this.proxy, CMD.respondToInformationRequest, { userId, designationId, answer });
  }

  withdraw(userId: string, designationId: string, reason: string): Promise<unknown> {
    return this.nats.sendNatsMessage(this.proxy, CMD.withdraw, { userId, designationId, reason });
  }

  resendHandover(userId: string, designationId: string): Promise<unknown> {
    return this.nats.sendNatsMessage(this.proxy, CMD.resendHandover, { userId, designationId });
  }

  list(userId: string, query: ListDesignationsQueryDto): Promise<unknown> {
    const { status, kind, orgId, pageNumber, pageSize } = query;
    return this.nats.sendNatsMessage(this.proxy, CMD.list, {
      userId,
      query: { status, kind, orgId, page: pageNumber, pageSize }
    });
  }

  read(userId: string, designationId: string): Promise<unknown> {
    return this.nats.sendNatsMessage(this.proxy, CMD.read, { userId, designationId });
  }
}
