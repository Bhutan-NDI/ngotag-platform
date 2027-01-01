import { Inject, Injectable } from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import { NATSClient } from '@credebl/common/NATSClient';
import { DESIGNATION_COMMANDS as CMD } from 'apps/organization/src/designations/designations.commands';
import {
  ListDesignationsQueryDto,
  OfferProofRequestDraftDto,
  ProposeDesignationDto,
  WithdrawAdoptionDto
} from './dtos/designation.dto';

/** Forwards to the organisation service, which decides every rule against its own records. Only the user's id is sent (S2, S3). */
@Injectable()
export class DesignationsService {
  constructor(
    @Inject('NATS_CLIENT') private readonly proxy: ClientProxy,
    private readonly nats: NATSClient
  ) {}

  propose(userId: string, proposal: ProposeDesignationDto): Promise<unknown> {
    const { orgId, officialEmail, officialName, legalBasis, scope } = proposal;
    return this.nats.sendNatsMessage(this.proxy, CMD.propose, {
      userId,
      proposal: { orgId, officialEmail, officialName, legalBasis, scope }
    });
  }

  offerDraft(userId: string, designationId: string, body: OfferProofRequestDraftDto): Promise<unknown> {
    const { entityType, requestDefinition, agreementReference, reviewedBy, reviewedAt } = body;
    return this.nats.sendNatsMessage(this.proxy, CMD.offerDraft, {
      userId,
      designationId,
      draft: { entityType, requestDefinition, agreementReference, reviewedBy, reviewedAt }
    });
  }

  adoptionConsole(orgId: string): Promise<unknown> {
    return this.nats.sendNatsMessage(this.proxy, CMD.adoptionConsole, { orgId });
  }

  adoptionDraft(orgId: string, entityType: string): Promise<unknown> {
    return this.nats.sendNatsMessage(this.proxy, CMD.adoptionDraft, { orgId, entityType });
  }

  withdrawAdoption(
    userId: string,
    orgId: string,
    entityType: string,
    { prepareNextVersion }: WithdrawAdoptionDto
  ): Promise<unknown> {
    return this.nats.sendNatsMessage(this.proxy, CMD.withdrawAdoption, {
      userId,
      orgId,
      entityType,
      prepareNextVersion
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

  activate(userId: string, designationId: string): Promise<unknown> {
    return this.nats.sendNatsMessage(this.proxy, CMD.activate, { userId, designationId });
  }

  listForPlatform(userId: string, query: ListDesignationsQueryDto): Promise<unknown> {
    const { status, kind, orgId, pageNumber, pageSize } = query;
    return this.nats.sendNatsMessage(this.proxy, CMD.list, {
      userId,
      query: { status, kind, orgId, page: pageNumber, pageSize }
    });
  }

  readForPlatform(userId: string, designationId: string): Promise<unknown> {
    return this.nats.sendNatsMessage(this.proxy, CMD.read, { userId, designationId });
  }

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

  removeNdiAccess(userId: string, orgId: string, designationId: string): Promise<unknown> {
    return this.nats.sendNatsMessage(this.proxy, CMD.removeNdiAccess, { userId, orgId, designationId });
  }

  restoreNdiAccess(userId: string, orgId: string, designationId: string): Promise<unknown> {
    return this.nats.sendNatsMessage(this.proxy, CMD.restoreNdiAccess, { userId, orgId, designationId });
  }
}
