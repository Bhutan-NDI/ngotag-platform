import { Injectable } from '@nestjs/common';
import { PrismaService } from '@credebl/prisma-service';
import { ActivationReadings, AgentReading } from './activation-checks';

@Injectable()
export class PrismaActivationReadings implements ActivationReadings {
  constructor(private readonly prisma: PrismaService) {}

  async agentOf(orgId: string): Promise<AgentReading | null> {
    const found = await this.prisma.org_agents.findUnique({
      where: { orgId },
      select: { agentSpinUpStatus: true, orgDid: true, ledgerId: true, ledgers: { select: { name: true } } }
    });
    return found
      ? {
          agentSpinUpStatus: found.agentSpinUpStatus,
          orgDid: found.orgDid,
          ledgerId: found.ledgerId,
          ledgerName: found.ledgers?.name ?? null
        }
      : null;
  }
}
