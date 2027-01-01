import { Logger } from '@nestjs/common';
import { RpcException } from '@nestjs/microservices';
import { DesignationsController } from '../designations.controller';
import { DesignationError, DesignationErrorCode } from '../designations.types';
import { PlatformDesignations } from '../platform-designations';

describe('DesignationsController (NATS)', () => {
  const platform = {
    propose: jest.fn(),
    approve: jest.fn(),
    refuse: jest.fn(),
    requestInformation: jest.fn(),
    respondToInformationRequest: jest.fn(),
    withdraw: jest.fn(),
    activate: jest.fn(),
    list: jest.fn(),
    read: jest.fn()
  };
  const logger = { error: jest.fn() } as unknown as Logger;
  const ndiAccess = { remove: jest.fn(), restore: jest.fn() };
  const withdrawals = { withdraw: jest.fn() };
  const controller = new DesignationsController(
    platform as unknown as PlatformDesignations,
    {} as never,
    ndiAccess as never,
    logger,
    {} as never,
    {} as never,
    withdrawals as never
  );

  const rpcError = async (work: Promise<unknown>): Promise<Record<string, unknown>> => {
    const error = await work.then(
      () => undefined,
      (e: unknown) => e
    );
    expect(error).toBeInstanceOf(RpcException);
    return (error as RpcException).getError() as Record<string, unknown>;
  };

  beforeEach(() => jest.resetAllMocks());

  it('passes only the user id and the request on to the register', async () => {
    platform.refuse.mockResolvedValue({ id: 'd1' });
    expect(await controller.refuse({ userId: 'u1', designationId: 'd1', reason: 'No basis' })).toEqual({ id: 'd1' });
    expect(platform.refuse).toHaveBeenCalledWith('u1', 'd1', 'No basis');

    platform.list.mockResolvedValue({ items: [] });
    await controller.list({ userId: 'u1' });
    expect(platform.list).toHaveBeenCalledWith('u1', {});
  });

  it('withdraws an adoption for the organisation in the request, and passes on nothing else', async () => {
    withdrawals.withdraw.mockResolvedValue({ version: 1 });
    const payload = { userId: 'u1', orgId: 'o1', entityType: 'PARTNERSHIP', prepareNextVersion: true, version: 9 };

    expect(await controller.withdrawAdoption(payload)).toEqual({ version: 1 });
    expect(withdrawals.withdraw).toHaveBeenCalledWith('u1', 'o1', {
      entityType: 'PARTNERSHIP',
      prepareNextVersion: true
    });
  });

  it('submits a designation for activation as the user who asked', async () => {
    platform.activate.mockResolvedValue({ outcome: 'RETRY' });
    expect(await controller.activate({ userId: 'u1', designationId: 'd1' })).toEqual({ outcome: 'RETRY' });
    expect(platform.activate).toHaveBeenCalledWith('u1', 'd1');
  });

  it('carries the status and code of the register to the gateway', async () => {
    platform.approve.mockRejectedValue(
      new DesignationError(DesignationErrorCode.SELF_APPROVAL, 'A second administrator must approve this.')
    );
    expect(await rpcError(controller.approve({ userId: 'u1', designationId: 'd1' }))).toEqual({
      statusCode: 403,
      message: 'A second administrator must approve this.',
      error: 'SELF_APPROVAL'
    });
  });

  it('refuses a request with no user before calling the register', async () => {
    expect(await rpcError(controller.read({ userId: '', designationId: 'd1' }))).toMatchObject({
      statusCode: 403,
      error: 'NOT_A_PLATFORM_ADMIN'
    });
    expect(platform.read).not.toHaveBeenCalled();
  });

  it("passes the owner, organisation and designation on when NDI's access is removed", async () => {
    ndiAccess.remove.mockResolvedValue({ id: 'd1' });
    expect(await controller.removeNdiAccess({ userId: 'u1', orgId: 'o1', designationId: 'd1' })).toEqual({ id: 'd1' });
    expect(ndiAccess.remove).toHaveBeenCalledWith('u1', 'o1', 'd1');
  });

  it("passes the same on when NDI's access is restored, and its code back when NDI has not accepted", async () => {
    ndiAccess.restore.mockResolvedValue({ id: 'd1' });
    const request = { userId: 'u1', orgId: 'o1', designationId: 'd1' };
    expect(await controller.restoreNdiAccess(request)).toEqual({ id: 'd1' });
    expect(ndiAccess.restore).toHaveBeenCalledWith('u1', 'o1', 'd1');

    ndiAccess.restore.mockRejectedValue(
      new DesignationError(DesignationErrorCode.NDI_ACCESS_NOT_ACCEPTED, 'Not accepted yet.')
    );
    expect(await rpcError(controller.restoreNdiAccess(request))).toMatchObject({
      statusCode: 503,
      error: 'NDI_ACCESS_NOT_ACCEPTED'
    });
  });

  it('answers 500 for anything unexpected, logging only its kind', async () => {
    platform.withdraw.mockRejectedValue(new TypeError('secret detail'));
    expect(await rpcError(controller.withdraw({ userId: 'u1', designationId: 'd1', reason: 'r' }))).toEqual({
      statusCode: 500,
      message: 'Something went wrong!'
    });
    expect(logger.error).toHaveBeenCalledWith('Designation request failed: TypeError');
  });
});
