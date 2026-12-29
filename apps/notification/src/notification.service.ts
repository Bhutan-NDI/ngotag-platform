import { BadGatewayException, BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import axios from 'axios';
import { INotification, IWebhookEndpoint, ISendNotification } from '../interfaces/notification.interfaces';
import { RpcException } from '@nestjs/microservices';
import { NotificationRepository } from './notification.repository';
import { ResponseMessages } from '@credebl/common/response-messages';
import { isValidWebhookUrl, webhookRequestOptions } from '@credebl/common';
import { HolderNotificationRepository } from './holder-notification.repository';
import { NotificationStatus } from '@credebl/enum/enum';
import {
  ICreateHolderNotification,
  IHolderNotification
} from '@credebl/common/interfaces/holder-notification.interfaces';

@Injectable()
export class NotificationService {
  private readonly logger = new Logger('NotificationService');
  constructor(
    private readonly notificationRepository: NotificationRepository,
    private readonly holderNotificationRepository: HolderNotificationRepository
  ) {}

  /**
   * Register organization webhook endpoint
   * @param payload
   * @returns Stored notification data
   */
  async registerOrgWebhookEndpoint(payload: IWebhookEndpoint): Promise<INotification> {
    try {
      const { isSafe } = await isValidWebhookUrl(payload.notificationWebhook);
      if (!isSafe) {
        throw new BadRequestException(ResponseMessages.notification.error.invalidUrl);
      }

      /**
       * Call the function for store the org webhook endpoint on notification table
       */
      const storeOrgWebhookEndpoint = await this.notificationRepository.storeOrgWebhookEndpoint(payload);
      return storeOrgWebhookEndpoint;
    } catch (error) {
      this.logger.error(`[registerEndpoint] - error in register org webhook endpoint: ${JSON.stringify(error)}`);
      throw new RpcException(error.response ? error.response : error);
    }
  }

  /**
   * Send notification for holder
   * @param payload
   * @returns Get notification details
   */
  async sendNotification(payload: ISendNotification): Promise<object> {
    try {
      const orgId = payload.clientCode;

      /**
       * Fetch the webhook endpoint by orgId
       */
      const getWebhookUrl = await this.notificationRepository.getOrgWebhookEndpoint(orgId);

      const webhookPayload = {
        fcmToken: payload.fcmToken,
        messageType: payload.messageType
      };

      const webhookUrl = getWebhookUrl?.notificationWebhook;
      if (!webhookUrl) {
        throw new NotFoundException(ResponseMessages.notification.error.notFound);
      }

      /**
       * Send notification details with webhook endpoint. Neither the response nor the error of the webhook goes back
       * to the caller, because that would expose whatever the address serves.
       */
      try {
        const { isSafe } = await isValidWebhookUrl(webhookUrl);
        if (!isSafe) {
          throw new Error('the webhook address is not allowed or cannot be resolved');
        }
        await axios.post(webhookUrl, webhookPayload, webhookRequestOptions());
      } catch (error) {
        const reason = error.response?.headers?.location ? 'the webhook answered with a redirect' : error.message;
        this.logger.error(`Error in sendNotification for orgId ${orgId}: ${reason}`);
        throw new BadGatewayException(ResponseMessages.notification.error.notDelivered);
      }

      return { delivered: true };
    } catch (error) {
      this.logger.error(`[registerEndpoint] - error in send notification: ${JSON.stringify(error)}`);
      throw new RpcException(error.response ? error.response : error);
    }
  }

  /**
   * Register holder notification
   * @param payload
   * @returns Stored notification data
   */
  async registerHolderNotification(payload: ICreateHolderNotification): Promise<IHolderNotification> {
    try {
      payload.state = NotificationStatus.INITIATED;
      const storeHolderNotification = await this.holderNotificationRepository.registerHolderNotification(payload);
      return storeHolderNotification;
    } catch (error) {
      this.logger.error(
        `[registerHolderNotification] - error in register holder notification: ${JSON.stringify(error)}`
      );
      throw new RpcException(error.response ? error.response : error);
    }
  }
}
