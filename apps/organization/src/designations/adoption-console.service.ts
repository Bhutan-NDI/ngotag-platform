import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '@credebl/prisma-service';
import { DesignationsService } from './designations.service';
import {
  Designation,
  DesignationError,
  DesignationErrorCode,
  DesignationStatus,
  MAX_PAGE_SIZE
} from './designations.types';
import { RequestedItem, requestedItems } from './proof-request-form';

export interface AdoptionVersionView {
  version: number;
  status: string;
  adoptedByName: string | null;
  adoptedAt: Date;
  withdrawnByName: string | null;
  withdrawnAt: Date | null;
}

export const VERSION_FIELDS = {
  version: true,
  status: true,
  adoptedBy: true,
  adoptedAt: true,
  withdrawnBy: true,
  withdrawnAt: true
} as const;

export function versionView(
  row: Prisma.adopted_proof_requestsGetPayload<{ select: typeof VERSION_FIELDS }>,
  names: Map<string, string>
): AdoptionVersionView {
  return {
    version: row.version,
    status: row.status,
    adoptedByName: names.get(row.adoptedBy) ?? null,
    adoptedAt: row.adoptedAt,
    withdrawnByName: (row.withdrawnBy && names.get(row.withdrawnBy)) || null,
    withdrawnAt: row.withdrawnAt
  };
}

export interface EntityTypeView {
  entityType: string;
  entityTypeLabel: string;
  /** Newest first. */
  versions: AdoptionVersionView[];
  draftReady: boolean;
  /** Always null: objections (A5) are not built. */
  objection: null;
}

export interface AuthorityConsoleView {
  organisationName: string | null;
  ndiAccess: 'PRESENT' | 'REMOVED';
  entityTypes: EntityTypeView[];
}

export interface AdoptionDraftView {
  draft: {
    id: string;
    entityType: string;
    entityTypeLabel: string;
    /** The version adopting it would write. */
    version: number;
    items: RequestedItem[];
    purpose: string;
    /** Empty, and `schema` null, until a draft names the credential template it goes with. */
    credentialContains: string[];
    agreementReference: string;
    draftedBy: 'NDI';
    schema: null;
  };
  objection: null;
}

export const labelOf = (entityType: string): string => entityType.replace(/[_-]+/g, ' ').trim().toLowerCase();

/** What an authority's members read about its adoptions (FLOW-ORG-03 steps 3 and 7). Changes nothing. */
@Injectable()
export class AdoptionConsoleService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly designations: DesignationsService
  ) {}

  async console(orgId: string): Promise<AuthorityConsoleView> {
    const active = await this.activeDesignations(orgId);
    if (!active.length) {
      throw new DesignationError(DesignationErrorCode.NOT_FOUND, 'This organisation has no active designation.');
    }
    const designationId = { in: active.map((item) => item.id) };
    const [adopted, drafts, organisationName, ndiAccess] = await Promise.all([
      this.prisma.adopted_proof_requests.findMany({
        where: { designationId },
        select: { designationId: true, entityType: true, ...VERSION_FIELDS },
        orderBy: { version: 'desc' }
      }),
      this.prisma.proof_request_drafts.findMany({
        where: { designationId, status: 'OFFERED' },
        select: { designationId: true, entityType: true }
      }),
      this.designations.organisationName(orgId),
      this.designations.ndiAccessInForce(active[0])
    ]);
    const names = await this.designations.namesOf(adopted.flatMap((row) => [row.adoptedBy, row.withdrawnBy]));

    const entityTypes = active.flatMap((designation) =>
      [...new Set(designation.scope.map((item) => item.entityType))].map((entityType) => {
        const isThis = (row: { designationId: string; entityType: string }): boolean =>
          row.designationId === designation.id && row.entityType === entityType;
        return {
          entityType,
          entityTypeLabel: labelOf(entityType),
          versions: adopted.filter(isThis).map((row) => versionView(row, names)),
          draftReady: drafts.some(isThis),
          objection: null
        };
      })
    );
    return {
      organisationName,
      ndiAccess: ndiAccess ? 'PRESENT' : 'REMOVED',
      entityTypes: entityTypes.sort((a, b) => a.entityType.localeCompare(b.entityType))
    };
  }

  async draft(orgId: string, entityType: string): Promise<AdoptionDraftView> {
    const designation = (await this.activeDesignations(orgId)).find((item) =>
      item.scope.some((scope) => scope.entityType === entityType)
    );
    const offered =
      designation &&
      (await this.prisma.proof_request_drafts.findFirst({
        where: { designationId: designation.id, entityType, status: 'OFFERED' },
        select: { id: true, requestDefinition: true, purpose: true, agreementReference: true }
      }));
    if (!offered) {
      throw new DesignationError(DesignationErrorCode.NOT_FOUND, 'There is no proof request to review yet.');
    }
    const latest = await this.prisma.adopted_proof_requests.aggregate({
      where: { designationId: designation.id, entityType },
      _max: { version: true }
    });
    return {
      draft: {
        id: offered.id,
        entityType,
        entityTypeLabel: labelOf(entityType),
        version: (latest._max.version ?? 0) + 1,
        items: requestedItems(offered.requestDefinition),
        purpose: offered.purpose,
        credentialContains: [],
        agreementReference: offered.agreementReference,
        draftedBy: 'NDI',
        schema: null
      },
      objection: null
    };
  }

  private async activeDesignations(orgId: string): Promise<Designation[]> {
    const { items } = await this.designations.list({
      orgId,
      status: DesignationStatus.ACTIVE,
      pageSize: MAX_PAGE_SIZE
    });
    return items;
  }
}
