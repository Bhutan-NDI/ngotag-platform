import { Logger } from '@nestjs/common';
import { RpcException } from '@nestjs/microservices';
import { OrganisationInvitationsController } from '../organisation-invitations.controller';
import { invitationError } from '../organisation-invitations.service';
import { InvitationErrorCode } from '../organisation-invitations.types';

const rpcError = (promise: Promise<unknown>): Promise<RpcException> =>
  promise.then(
    () => {
      throw new Error('expected the call to fail');
    },
    (error: RpcException) => error
  );

describe('OrganisationInvitationsController', () => {
  const actor = { id: 'user-1', email: 'name@agency.gov.bt', isEmailVerified: true, isRootAccount: false };

  function setUp(
    service: Record<string, jest.Mock>,
    loadActor: jest.Mock = jest.fn(async () => actor)
  ): { controller: OrganisationInvitationsController; loadActor: jest.Mock; logger: { error: jest.Mock } } {
    const logger = { error: jest.fn() };
    const controller = new OrganisationInvitationsController(
      service as never,
      { loadActor } as never,
      logger as unknown as Logger
    );
    return { controller, loadActor, logger };
  }

  it('reads the actor from the platform record, never from the payload (S3, AC-23)', async () => {
    const accept = jest.fn(async () => ({ status: 'ACCEPTED' }));
    const { controller, loadActor } = setUp({ accept });

    await controller.respond({
      userId: 'user-1',
      invitationId: 'inv-1',
      decision: 'ACCEPT',
      email: 'someone.else@agency.gov.bt'
    } as never);

    expect(loadActor).toHaveBeenCalledWith('user-1');
    expect(accept).toHaveBeenCalledWith(actor, 'inv-1');
  });

  it("passes the FLOW-ONB-02 code as `error` and the HTTP status as `statusCode`, for the gateway's filter", async () => {
    const approve = jest.fn(async () => {
      throw invitationError(InvitationErrorCode.E11_SELF_APPROVAL);
    });
    const { controller } = setUp({ approve });

    const error = await rpcError(controller.approve({ userId: 'user-1', invitationId: 'inv-1' }));

    expect(error).toBeInstanceOf(RpcException);
    expect(error.getError()).toEqual({
      statusCode: 403,
      message: 'A second administrator must approve this.',
      error: InvitationErrorCode.E11_SELF_APPROVAL
    });
  });

  it('refuses an unknown user as E1, without calling the service', async () => {
    const create = jest.fn();
    const { controller } = setUp(
      { create },
      jest.fn(async () => null)
    );

    const error = await rpcError(controller.create({ userId: 'nobody', invitation: {} as never }));

    expect(error.getError()).toMatchObject({ statusCode: 403, error: InvitationErrorCode.E1_NOT_AUTHORISED });
    expect(create).not.toHaveBeenCalled();
  });

  it('hides unexpected failures behind a generic 500, logging only the error name', async () => {
    const listForInvitee = jest.fn(async () => {
      throw new TypeError('connection to postgres://user:secret@db failed');
    });
    const { controller, logger } = setUp({ listForInvitee });

    const error = await rpcError(controller.listForInvitee({ userId: 'user-1' }));

    expect(error.getError()).toEqual({ statusCode: 500, message: 'Something went wrong!' });
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain('secret');
  });

  it('routes the Platform Admin list, resend and revoke to the service with the actor from the record', async () => {
    const listForPlatform = jest.fn(async () => ({ totalItems: 0, items: [] }));
    const resend = jest.fn(async () => ({ delivered: true }));
    const revoke = jest.fn(async () => ({ status: 'REVOKED' }));
    const { controller } = setUp({ listForPlatform, resend, revoke });

    await controller.listForPlatform({ userId: 'user-1' });
    await controller.listForPlatform({ userId: 'user-1', query: { status: 'PENDING' } });
    await controller.resend({ userId: 'user-1', invitationId: 'inv-1' });
    await controller.revoke({ userId: 'user-1', invitationId: 'inv-1', reason: 'Wrong address' });

    expect(listForPlatform).toHaveBeenNthCalledWith(1, actor, {});
    expect(listForPlatform).toHaveBeenNthCalledWith(2, actor, { status: 'PENDING' });
    expect(resend).toHaveBeenCalledWith(actor, 'inv-1');
    expect(revoke).toHaveBeenCalledWith(actor, 'inv-1', 'Wrong address');
  });

  it('refuses a decision other than ACCEPT or DECLINE', async () => {
    const { controller } = setUp({ accept: jest.fn(), decline: jest.fn() });

    const error = await rpcError(
      controller.respond({ userId: 'user-1', invitationId: 'inv-1', decision: 'MAYBE' as never })
    );

    expect(error.getError()).toMatchObject({ statusCode: 400, error: InvitationErrorCode.INVALID_REQUEST });
  });
});
