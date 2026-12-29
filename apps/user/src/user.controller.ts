import {
  ICheckUserDetails,
  IOrgUsers,
  IRestrictedUserSession,
  ISessionDetails,
  ISessions,
  IUserDeletedActivity,
  IUserForgotPassword,
  IUserInformation,
  IUserResetPassword,
  IUserSignIn,
  IUsersProfile,
  IOwnUsersProfile,
  Payload,
  PlatformSettings,
  UpdateUserProfile,
  UserKeycloakId
} from '../interfaces/user.interface';
import {
  IResetPasswordResponse,
  ISendVerificationEmail,
  ISignInUser,
  ISignUpUserResponse,
  IUserInvitations,
  IEmailVerifiedResponse,
  ISetPasswordTokenCheck,
  IVerificationMailUser
} from '@credebl/common/interfaces/user.interface';
// eslint-disable-next-line camelcase
import { client_aliases, user, user_org_roles } from '@prisma/client';

import { AcceptRejectInvitationDto } from '../dtos/accept-reject-invitation.dto';
import { AddPasskeyDetailsDto, AddUserDetailsUsernameBasedDto } from 'apps/api-gateway/src/user/dto/add-user.dto';
import { Controller } from '@nestjs/common';
import { IUsersActivity } from 'libs/user-activity/interface';
import { MessagePattern } from '@nestjs/microservices';
import { UserService } from './user.service';
import { VerifyEmailTokenDto } from '../dtos/verify-email.dto';

@Controller()
export class UserController {
  constructor(private readonly userService: UserService) {}

  /**
   * Description: Fetch client aliases are its url
   * @param email
   * @returns Client alias and its url
   */
  @MessagePattern({ cmd: 'get-client-alias-and-url' })
  // eslint-disable-next-line camelcase
  async getClientAliases(): Promise<client_aliases[]> {
    return this.userService.getClientAliases();
  }

  /**
   * Description: Registers new user
   * @param email
   * @returns User's verification email sent status
   */
  @MessagePattern({ cmd: 'send-verification-mail' })
  async sendVerificationMail(payload: {
    userEmailVerification: ISendVerificationEmail;
  }): Promise<IVerificationMailUser> {
    return this.userService.sendVerificationMail(payload.userEmailVerification);
  }

  /**
   * Description: Verify user's email
   * @param email
   * @param verificationcode
   * @returns User's email verification status
   */
  @MessagePattern({ cmd: 'user-email-verification' })
  async verifyEmail(payload: { param: VerifyEmailTokenDto }): Promise<IEmailVerifiedResponse> {
    return this.userService.verifyEmail(payload.param);
  }

  /** Emails a fresh set-password link for an expired token. */
  @MessagePattern({ cmd: 'request-set-password-link' })
  async requestSetPasswordLink(payload: { setPasswordToken: string }): Promise<void> {
    return this.userService.requestSetPasswordLink(payload.setPasswordToken);
  }

  @MessagePattern({ cmd: 'check-set-password-token' })
  async checkSetPasswordToken(payload: { setPasswordToken: string }): Promise<ISetPasswordTokenCheck> {
    return this.userService.checkSetPasswordToken(payload.setPasswordToken);
  }
  /**
   * @body loginUserDto
   * @returns User's access token details
   */

  @MessagePattern({ cmd: 'user-holder-login' })
  async login(payload: IUserSignIn): Promise<ISignInUser> {
    const loginRes = await this.userService.login(payload);
    return loginRes;
  }

  @MessagePattern({ cmd: 'fetch-session-details' })
  async getSession(payload: { sessionId: string }): Promise<ISessionDetails> {
    return this.userService.getSession(payload?.sessionId);
  }

  @MessagePattern({ cmd: 'check-session-details' })
  async checkSession(sessionId: string): Promise<ISessionDetails> {
    return this.userService.checkSession(sessionId);
  }

  @MessagePattern({ cmd: 'refresh-token-details' })
  async refreshTokenDetails(refreshToken: string): Promise<ISignInUser> {
    return this.userService.refreshTokenDetails(refreshToken);
  }

  @MessagePattern({ cmd: 'session-details-by-userId' })
  async userSessions(userId: string): Promise<IRestrictedUserSession[]> {
    return this.userService.userSessions(userId);
  }

  @MessagePattern({ cmd: 'delete-session-by-sessionId' })
  async deleteSession(payload: { sessionId: string; userId: string }): Promise<{ message: string }> {
    return this.userService.deleteSession(payload.sessionId, payload.userId);
  }

  @MessagePattern({ cmd: 'user-reset-password' })
  async resetPassword(payload: IUserResetPassword): Promise<IResetPasswordResponse> {
    return this.userService.resetPassword(payload);
  }

  @MessagePattern({ cmd: 'user-set-token-password' })
  async resetTokenPassword(payload: IUserResetPassword): Promise<IResetPasswordResponse> {
    return this.userService.resetTokenPassword(payload);
  }

  @MessagePattern({ cmd: 'user-forgot-password' })
  async forgotPassword(payload: IUserForgotPassword): Promise<IResetPasswordResponse> {
    return this.userService.forgotPassword(payload);
  }

  @MessagePattern({ cmd: 'get-user-profile' })
  async getProfile(payload: { id }): Promise<IOwnUsersProfile> {
    return this.userService.getProfile(payload);
  }

  @MessagePattern({ cmd: 'get-user-public-profile' })
  async getPublicProfile(payload: { username }): Promise<IUsersProfile> {
    return this.userService.getPublicProfile(payload);
  }
  /**
   * @returns User details
   */
  @MessagePattern({ cmd: 'update-user-profile' })
  async updateUserProfile(payload: { updateUserProfileDto: UpdateUserProfile }): Promise<user> {
    return this.userService.updateUserProfile(payload.updateUserProfileDto);
  }

  @MessagePattern({ cmd: 'get-user-by-supabase' })
  async findSupabaseUser(payload: { id }): Promise<object> {
    return this.userService.findSupabaseUser(payload);
  }

  @MessagePattern({ cmd: 'get-user-by-keycloak' })
  async findKeycloakUser(payload: { id }): Promise<object> {
    return this.userService.findKeycloakUser(payload);
  }

  @MessagePattern({ cmd: 'get-user-by-mail' })
  async findUserByEmail(payload: { email }): Promise<object> {
    return this.userService.findUserByEmail(payload);
  }

  @MessagePattern({ cmd: 'get-user-by-user-id' })
  async findUserByUserId(id: string): Promise<object> {
    return this.userService.findUserByUserId(id);
  }

  /**
   * @returns Organization invitation data
   */
  @MessagePattern({ cmd: 'get-org-invitations' })
  async invitations(payload: { id; status; pageNumber; pageSize; search }): Promise<IUserInvitations> {
    return this.userService.invitations(payload);
  }

  /**
   *
   * @param payload
   * @returns Organization invitation status  fetch-organization-users
   */
  @MessagePattern({ cmd: 'accept-reject-invitations' })
  async acceptRejectInvitations(payload: {
    acceptRejectInvitation: AcceptRejectInvitationDto;
    userId: string;
  }): Promise<IUserInvitations> {
    return this.userService.acceptRejectInvitations(payload.acceptRejectInvitation, payload.userId);
  }

  /**
   *
   * @param payload
   * @returns organization users list
   */
  @MessagePattern({ cmd: 'fetch-organization-user' })
  async getOrganizationUsers(payload: { orgId: string } & Payload): Promise<IOrgUsers> {
    return this.userService.getOrgUsers(payload.orgId, payload.pageNumber, payload.pageSize, payload.search);
  }

  /**
   * @param payload
   * @returns organization users list
   */
  @MessagePattern({ cmd: 'fetch-users' })
  async get(payload: { pageNumber: number; pageSize: number; search: string }): Promise<object> {
    const users = this.userService.get(payload.pageNumber, payload.pageSize, payload.search);
    return users;
  }

  /**
   * @param email
   * @returns User's email exist status
   * */
  @MessagePattern({ cmd: 'check-user-exist' })
  async checkUserExist(payload: { userEmail: string }): Promise<ICheckUserDetails> {
    return this.userService.checkUserExist(payload.userEmail);
  }
  /**
   * @body userInfo
   * @returns User's registration status
   */
  @MessagePattern({ cmd: 'add-user' })
  async addUserDetailsInKeyCloak(payload: { userInfo: IUserInformation }): Promise<ISignUpUserResponse> {
    return this.userService.createUserForToken(payload.userInfo);
  }

  /**
   * @body userInfo
   * @returns User's registration status (username-based, no email)
   */
  @MessagePattern({ cmd: 'add-user-username-based' })
  async addUserDetailsUsernameBased(payload: {
    userInfo: AddUserDetailsUsernameBasedDto;
  }): Promise<ISignUpUserResponse> {
    return this.userService.createUserForUsernameToken(payload.userInfo);
  }

  /**
   * @body loginUserDto
   * @returns User's access token details (username-based, no email)
   */
  @MessagePattern({ cmd: 'username-holder-login' })
  async usernameLogin(payload: { username: string; password?: string; isPasskey?: boolean }): Promise<ISignInUser> {
    return this.userService.usernameLogin(payload);
  }

  /**
   * @param userId
   * @returns deleted user record
   */
  @MessagePattern({ cmd: 'delete-user' })
  async deleteUser(userId: string): Promise<user> {
    return this.userService.deleteUser(userId);
  }

  // Fetch Users recent activities
  @MessagePattern({ cmd: 'get-user-activity' })
  async getUserActivity(payload: { userId: string; limit: number }): Promise<IUsersActivity[]> {
    return this.userService.getUserActivity(payload.userId, payload.limit);
  }

  @MessagePattern({ cmd: 'add-passkey' })
  async addPasskey(payload: { userEmail: string; userInfo: AddPasskeyDetailsDto }): Promise<string | object> {
    return this.userService.addPasskey(payload.userEmail, payload.userInfo);
  }
  /**
   * @returns platform settings updated status
   */
  @MessagePattern({ cmd: 'update-platform-settings' })
  async updatePlatformSettings(payload: { platformSettings: PlatformSettings }): Promise<string> {
    return this.userService.updatePlatformSettings(payload.platformSettings);
  }
  /**
   * @returns platform settings
   */
  @MessagePattern({ cmd: 'fetch-platform-settings' })
  async getPlatformSettings(): Promise<object> {
    return this.userService.getPlatformSettings();
  }

  @MessagePattern({ cmd: 'org-deleted-activity' })
  async updateOrgDeletedActivity(payload: {
    orgId;
    userId;
    deletedBy;
    recordType;
    userEmail;
    txnMetadata;
  }): Promise<IUserDeletedActivity> {
    return this.userService.updateOrgDeletedActivity(
      payload.orgId,
      payload.userId,
      payload.deletedBy,
      payload.recordType,
      payload.userEmail,
      payload.txnMetadata
    );
  }

  @MessagePattern({ cmd: 'get-user-details-by-userId' })
  async getUserDetailsByUserId(payload: { userId: string }): Promise<string> {
    const { userId } = payload;
    return this.userService.getUserDetails(userId);
  }

  @MessagePattern({ cmd: 'get-user-keycloak-id' })
  async getUserKeycloakIdByEmail(userEmails: string[]): Promise<UserKeycloakId[]> {
    return this.userService.getUserKeycloakIdByEmail(userEmails);
  }

  @MessagePattern({ cmd: 'get-user-info-by-user-email-keycloak' })
  async getUserByUserIdInKeycloak(payload: { email }): Promise<string> {
    return this.userService.getUserByUserIdInKeycloak(payload.email);
  }

  @MessagePattern({ cmd: 'get-user-info-by-username-keycloak' })
  async getUserByUsernameInKeycloak(payload: { username: string }): Promise<string> {
    return this.userService.getUserByUsernameInKeycloak(payload.username);
  }

  @MessagePattern({ cmd: 'get-user-organizations' })
  // eslint-disable-next-line camelcase
  async getuserOrganizationByUserId(payload: { userId: string }): Promise<user_org_roles[]> {
    return this.userService.getuserOrganizationByUserId(payload.userId);
  }

  @MessagePattern({ cmd: 'user-logout' })
  async logout(logoutUserDto: ISessions): Promise<string> {
    return this.userService.logout(logoutUserDto);
  }
}
