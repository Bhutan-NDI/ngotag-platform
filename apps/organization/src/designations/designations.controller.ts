import { Controller, HttpException, Logger } from '@nestjs/common';
import { MessagePattern, Payload } from '@nestjs/microservices';
import { toRpc } from '../organisation-invitations/organisation-invitations.controller';
import { AdoptionConsoleService } from './adoption-console.service';
import { AdoptionWithdrawalInput, AdoptionWithdrawalService } from './adoption-withdrawal.service';
import { AdoptionDraftsService, ProofRequestDraftInput } from './adoption-drafts.service';
import { DesignationDecisionsService } from './designation-decisions.service';
import { DESIGNATION_COMMANDS } from './designations.commands';
import { DesignationError, DesignationErrorCode, DesignationFilter } from './designations.types';
import { NdiAccessService } from './ndi-access.service';
import { KindEProposal, PlatformDesignations } from './platform-designations';

interface ActorPayload {
  userId: string;
}

interface DesignationPayload extends ActorPayload {
  designationId: string;
}

interface OrganisationPayload {
  userId: string;
  orgId: string;
}

/**
 * The designation endpoints over NATS from the API gateway: the Platform Admins' (FLOW-ORG-02 A1, A3, E12) and the
 * authority's (read, accept, decline). Only the user's id arrives; the register reads their roles, root flag and
 * identity anchor from the platform's own records (S2, S3). Errors carry the register's code in `error`, as the
 * invitation endpoints carry theirs.
 */
@Controller()
export class DesignationsController {
  constructor(
    private readonly designations: PlatformDesignations,
    private readonly decisions: DesignationDecisionsService,
    private readonly ndiAccess: NdiAccessService,
    private readonly logger: Logger,
    private readonly drafts: AdoptionDraftsService,
    private readonly adoptions: AdoptionConsoleService,
    private readonly withdrawals: AdoptionWithdrawalService
  ) {}

  @MessagePattern({ cmd: DESIGNATION_COMMANDS.propose })
  propose(@Payload() payload: ActorPayload & { proposal: KindEProposal }): Promise<unknown> {
    return this.run(payload, (userId) => this.designations.propose(userId, payload.proposal));
  }

  @MessagePattern({ cmd: DESIGNATION_COMMANDS.approve })
  approve(@Payload() payload: DesignationPayload): Promise<unknown> {
    return this.run(payload, (userId) => this.designations.approve(userId, payload.designationId));
  }

  @MessagePattern({ cmd: DESIGNATION_COMMANDS.refuse })
  refuse(@Payload() payload: DesignationPayload & { reason: string }): Promise<unknown> {
    return this.run(payload, (userId) => this.designations.refuse(userId, payload.designationId, payload.reason));
  }

  @MessagePattern({ cmd: DESIGNATION_COMMANDS.requestInformation })
  requestInformation(@Payload() payload: DesignationPayload & { question: string }): Promise<unknown> {
    return this.run(payload, (userId) =>
      this.designations.requestInformation(userId, payload.designationId, payload.question)
    );
  }

  @MessagePattern({ cmd: DESIGNATION_COMMANDS.respondToInformationRequest })
  respondToInformationRequest(@Payload() payload: DesignationPayload & { answer: string }): Promise<unknown> {
    return this.run(payload, (userId) =>
      this.designations.respondToInformationRequest(userId, payload.designationId, payload.answer)
    );
  }

  @MessagePattern({ cmd: DESIGNATION_COMMANDS.withdraw })
  withdraw(@Payload() payload: DesignationPayload & { reason: string }): Promise<unknown> {
    return this.run(payload, (userId) => this.designations.withdraw(userId, payload.designationId, payload.reason));
  }

  @MessagePattern({ cmd: DESIGNATION_COMMANDS.resendHandover })
  resendHandover(@Payload() payload: DesignationPayload): Promise<unknown> {
    return this.run(payload, (userId) => this.designations.resendHandover(userId, payload.designationId));
  }

  @MessagePattern({ cmd: DESIGNATION_COMMANDS.activate })
  activate(@Payload() payload: DesignationPayload): Promise<unknown> {
    return this.run(payload, (userId) => this.designations.activate(userId, payload.designationId));
  }

  @MessagePattern({ cmd: DESIGNATION_COMMANDS.list })
  list(@Payload() payload: ActorPayload & { query?: DesignationFilter }): Promise<unknown> {
    return this.run(payload, (userId) => this.designations.list(userId, payload.query ?? {}));
  }

  @MessagePattern({ cmd: DESIGNATION_COMMANDS.read })
  read(@Payload() payload: DesignationPayload): Promise<unknown> {
    return this.run(payload, (userId) => this.designations.read(userId, payload.designationId));
  }

  @MessagePattern({ cmd: DESIGNATION_COMMANDS.offerDraft })
  offerDraft(@Payload() payload: DesignationPayload & { draft: ProofRequestDraftInput }): Promise<unknown> {
    return this.run(payload, (userId) => this.drafts.offer(userId, payload.designationId, payload.draft));
  }

  @MessagePattern({ cmd: DESIGNATION_COMMANDS.listForOrganisation })
  listForOrganisation(@Payload() payload: OrganisationPayload): Promise<unknown> {
    return this.runForOrganisation(() => this.decisions.list(payload.userId, payload.orgId));
  }

  @MessagePattern({ cmd: DESIGNATION_COMMANDS.readForOrganisation })
  readForOrganisation(@Payload() payload: OrganisationPayload & { designationId: string }): Promise<unknown> {
    return this.runForOrganisation(() => this.decisions.read(payload.userId, payload.orgId, payload.designationId));
  }

  @MessagePattern({ cmd: DESIGNATION_COMMANDS.accept })
  accept(@Payload() payload: OrganisationPayload & { designationId: string }): Promise<unknown> {
    return this.runForOrganisation(() => this.decisions.accept(payload.userId, payload.orgId, payload.designationId));
  }

  @MessagePattern({ cmd: DESIGNATION_COMMANDS.decline })
  decline(@Payload() payload: OrganisationPayload & { designationId: string; reason: string }): Promise<unknown> {
    return this.runForOrganisation(() =>
      this.decisions.decline(payload.userId, payload.orgId, payload.designationId, payload.reason)
    );
  }

  @MessagePattern({ cmd: DESIGNATION_COMMANDS.removeNdiAccess })
  removeNdiAccess(@Payload() payload: OrganisationPayload & { designationId: string }): Promise<unknown> {
    return this.runForOrganisation(() => this.ndiAccess.remove(payload.userId, payload.orgId, payload.designationId));
  }

  @MessagePattern({ cmd: DESIGNATION_COMMANDS.restoreNdiAccess })
  restoreNdiAccess(@Payload() payload: OrganisationPayload & { designationId: string }): Promise<unknown> {
    return this.runForOrganisation(() => this.ndiAccess.restore(payload.userId, payload.orgId, payload.designationId));
  }

  @MessagePattern({ cmd: DESIGNATION_COMMANDS.adoptionConsole })
  adoptionConsole(@Payload() payload: { orgId: string }): Promise<unknown> {
    return this.runForOrganisation(() => this.adoptions.console(payload.orgId));
  }

  @MessagePattern({ cmd: DESIGNATION_COMMANDS.adoptionDraft })
  adoptionDraft(@Payload() payload: { orgId: string; entityType: string }): Promise<unknown> {
    return this.runForOrganisation(() => this.adoptions.draft(payload.orgId, payload.entityType));
  }

  @MessagePattern({ cmd: DESIGNATION_COMMANDS.withdrawAdoption })
  withdrawAdoption(@Payload() payload: OrganisationPayload & AdoptionWithdrawalInput): Promise<unknown> {
    const { userId, orgId, entityType, prepareNextVersion } = payload;
    return this.runForOrganisation(() => this.withdrawals.withdraw(userId, orgId, { entityType, prepareNextVersion }));
  }

  private async runForOrganisation<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (!(error instanceof HttpException)) {
        this.logger.error(`Designation request failed: ${(error as Error)?.name ?? 'unknown error'}`);
      }
      throw toRpc(error);
    }
  }

  private async run<T>(payload: ActorPayload, work: (userId: string) => Promise<T>): Promise<T> {
    try {
      const userId = 'string' === typeof payload?.userId ? payload.userId : '';
      if (!userId) {
        throw new DesignationError(DesignationErrorCode.NOT_A_PLATFORM_ADMIN, 'Only a Platform Admin can do this.');
      }
      return await work(userId);
    } catch (error) {
      if (!(error instanceof HttpException)) {
        this.logger.error(`Designation request failed: ${(error as Error)?.name ?? 'unknown error'}`);
      }
      throw toRpc(error);
    }
  }
}
