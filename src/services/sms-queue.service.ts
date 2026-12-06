import { Types } from 'mongoose';
import { SMSQueue } from '@/models/sms-queue.model';
import { SMSLog } from '@/models/sms-log.model';
import { Delivery } from '@/models/delivery.model';
import {
  SMS_QUEUE_STATUS,
  SMS_QUEUE_CONFIG,
  ISMSQueue,
  ISMSQueueLean,
  ISMSQueueCreateInput,
  ISMSQueueBatchResult,
  ISMSQueueStats,
} from '@/types/sms-queue.type';
import { SMSStatus } from '@/types/sms-notification.type';
import { SMSNotificationService } from '@/services/sms-notification.service';
import Logger from '@/utils/logger';
import { UserService } from '@/services/user.service';

/**
 * SMS Queue Service
 * Handles queue operations for SMS notifications
 */
export class SMSQueueService {
  private smsNotificationService: SMSNotificationService;

  private userService: UserService;

  constructor() {
    this.smsNotificationService = new SMSNotificationService();
    this.userService = new UserService();
  }

  /**
   * Add single delivery to SMS queue
   */
  async addToQueue(input: ISMSQueueCreateInput): Promise<ISMSQueue> {
    // Check if already in queue with pending/processing status
    const existing = await SMSQueue.findOne({
      deliveryId: input.deliveryId,
      status: { $in: [SMS_QUEUE_STATUS.PENDING, SMS_QUEUE_STATUS.PROCESSING] },
    });

    if (existing) {
      Logger.warn('Delivery already in queue', { deliveryId: input.deliveryId });
      return existing;
    }

    const queueItem = new SMSQueue({
      deliveryId: input.deliveryId,
      userId: input.userId,
      status: SMS_QUEUE_STATUS.PENDING,
      retryCount: 0,
    });

    await queueItem.save();
    Logger.info('Added to SMS queue', { deliveryId: input.deliveryId, queueId: queueItem._id });
    return queueItem;
  }

  escapeRegex = (value: string): string => {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  };

  getDestinationDownQuantity = (downItems: unknown, routeCode?: string): number => {
    if (!routeCode || typeof downItems !== 'string' || !downItems.trim()) {
      return 0;
    }

    const normalizedDownItems = downItems.toUpperCase();
    const normalizedRouteCode = routeCode.toUpperCase();

    /**
     * Match tất cả mã xuống hàng thuộc đúng trạm đích.
     *
     * Ví dụ routeCode = LX:
     * - LX000436[2] => +2
     * - LX000437[2] => +2
     * - CT000434[2] => bỏ qua
     */
    const regex = new RegExp(`${this.escapeRegex(normalizedRouteCode)}\\d+\\[(\\d+)\\]`, 'g');

    let total = 0;
    let match: RegExpExecArray | null;

    while ((match = regex.exec(normalizedDownItems)) !== null) {
      total += Number(match[1] || 0);
    }

    return total;
  };

  /**
   * Add multiple deliveries to queue
   */
  async addBulkToQueue(
    deliveryIds: string[],
    userId: string,
    retryOnly = false
  ): Promise<{ added: number; skipped: number }> {
    const selectedRouteId = await this.userService.getUserSelectedRouteId(userId);
    // Step 1: Find deliveries with valid smsStatus
    const validStatusDeliveries = await Delivery.find({
      _id: { $in: deliveryIds },
      toRoute: selectedRouteId,
      isReturn: { $ne: true },
      smsStatus: {
        $in: retryOnly
          ? [SMSStatus.NOT_SENT, SMSStatus.PHONE_ERROR]
          : [null, SMSStatus.NOT_SENT, SMSStatus.PHONE_ERROR],
      },
    })
      .select('_id quantity downItems toRoute isQuantityChecked updatedAt')
      .populate({
        path: 'toRoute',
        select: 'code name',
      })
      .lean();

    if (validStatusDeliveries.length === 0) {
      return { added: 0, skipped: deliveryIds.length };
    }

    const eligibleIds: string[] = [];
    const notArrivedDestinationIds: string[] = [];
    const needsQuantityCheckIds: string[] = [];

    for (const d of validStatusDeliveries) {
      const quantity = Number(d.quantity || 0);

      const toRoute = d.toRoute as unknown as {
        _id?: unknown;
        code?: string;
        name?: string;
      };

      const toRouteCode = toRoute?.code;
      const destinationDownQuantity = this.getDestinationDownQuantity(d.downItems, toRouteCode);

      // Chưa có mã xuống hàng đúng trạm đích
      if (destinationDownQuantity <= 0) {
        notArrivedDestinationIds.push(d._id.toString());
        continue;
      }

      /**
       * Đã xuống đúng trạm đích nhưng chưa đủ số lượng:
       * - Nếu chưa xác nhận kiểm kê => đưa vào danh sách kiểm kê, không gửi SMS
       * - Nếu đã xác nhận kiểm kê => cho gửi SMS
       */
      if (destinationDownQuantity < quantity && d.isQuantityChecked !== true) {
        needsQuantityCheckIds.push(d._id.toString());
        continue;
      }

      // Đủ điều kiện gửi SMS:
      // - xuống đủ số lượng tại trạm đích
      // - hoặc thiếu số lượng nhưng đã xác nhận kiểm kê
      eligibleIds.push(d._id.toString());
    }

    // Quan trọng: đảm bảo đơn thiếu số lượng sẽ hiện ở API kiểm kê
    if (needsQuantityCheckIds.length > 0) {
      await Delivery.updateMany(
        { _id: { $in: needsQuantityCheckIds } },
        { $set: { isQuantityChecked: false } }
      );
    }

    if (eligibleIds.length === 0) {
      Logger.warn('No deliveries eligible for SMS queue after checking destination downItems', {
        total: deliveryIds.length,
        notArrivedDestination: notArrivedDestinationIds.length,
        needsQuantityCheck: needsQuantityCheckIds.length,
      });

      return { added: 0, skipped: deliveryIds.length };
    }

    // Step 2: Find which ones are already in queue
    const existingInQueue = await SMSQueue.find({
      deliveryId: { $in: eligibleIds },
      status: { $in: [SMS_QUEUE_STATUS.PENDING, SMS_QUEUE_STATUS.PROCESSING] },
    }).select('deliveryId');

    const existingIds = new Set(existingInQueue.map(q => q.deliveryId.toString()));

    // Step 3: Filter out existing ones
    const idsToAdd = eligibleIds.filter(id => !existingIds.has(id));

    if (idsToAdd.length === 0) {
      return { added: 0, skipped: deliveryIds.length };
    }

    // The delivery ID identifies one outstanding job, even across concurrent requests.
    const previousLog = retryOnly
      ? await SMSLog.findOne({ deliveryId: idsToAdd[0] }).sort({ createdAt: -1 }).select('_id')
      : null;
    const inserted = await SMSQueue.bulkWrite(
      idsToAdd.map(id => ({
        updateOne: {
          filter: { _id: new Types.ObjectId(id) },
          update: {
            $setOnInsert: {
              deliveryId: new Types.ObjectId(id),
              userId: new Types.ObjectId(userId),
              status: SMS_QUEUE_STATUS.PENDING,
              retryCount: 0,
            },
          },
          upsert: true,
        },
      }))
    );
    const addedIds = Object.values(inserted.upsertedIds);
    if (addedIds.length > 0) {
      const insertedIds = new Set(addedIds.map(id => id.toString()));
      const snapshots = validStatusDeliveries
        .filter(delivery => insertedIds.has(delivery._id.toString()))
        .map(delivery => ({ _id: delivery._id, updatedAt: delivery.updatedAt }));
      await Delivery.updateMany(
        { $or: snapshots, smsStatus: { $in: [null, SMSStatus.NOT_SENT, SMSStatus.PHONE_ERROR] } },
        { $set: { smsStatus: SMSStatus.WAITING_ZALO_SMS } }
      );
      if (previousLog) {
        await SMSLog.updateOne({ _id: previousLog._id }, { $inc: { retryCount: 1 } });
      }
    }

    const added = addedIds.length;
    const skipped = deliveryIds.length - added;

    Logger.info('Bulk add to SMS queue completed', {
      added,
      skipped,
      total: deliveryIds.length,
      notArrivedDestination: notArrivedDestinationIds.length,
      needsQuantityCheck: needsQuantityCheckIds.length,
    });

    return { added, skipped };
  }

  /**
   * Get next batch of pending records for processing (FIFO)
   */
  async getNextBatch(batchSize: number = SMS_QUEUE_CONFIG.BATCH_SIZE): Promise<ISMSQueueLean[]> {
    return SMSQueue.find({ status: SMS_QUEUE_STATUS.PENDING })
      .sort({ createdAt: 1 }) // FIFO: oldest first
      .limit(batchSize)
      .lean<ISMSQueueLean[]>();
  }

  /**
   * Mark records as processing
   */
  async markAsProcessing(queueIds: string[]): Promise<number> {
    const result = await SMSQueue.updateMany(
      {
        _id: { $in: queueIds },
        status: SMS_QUEUE_STATUS.PENDING,
      },
      {
        $set: { status: SMS_QUEUE_STATUS.PROCESSING },
      }
    );
    return result.modifiedCount;
  }

  /**
   * Delete queue item after successful processing
   */
  async markAsCompleted(queueId: string): Promise<void> {
    await SMSQueue.findByIdAndDelete(queueId);
  }

  /**
   * Mark as failed with error info, delete if max retries reached
   */
  async markAsFailed(queueId: string, errorCode?: string, errorMessage?: string): Promise<void> {
    const queueItem = await SMSQueue.findById(queueId);
    if (!queueItem) {
      return;
    }

    const newRetryCount = queueItem.retryCount + 1;

    // If retry count exceeds max, update delivery status and delete the record
    if (newRetryCount >= SMS_QUEUE_CONFIG.MAX_RETRY_COUNT) {
      Logger.warn('SMS Queue item reached max retries, deleting', {
        queueId,
        deliveryId: queueItem.deliveryId,
        retryCount: newRetryCount,
        errorCode,
        errorMessage,
      });

      // Update delivery smsStatus to PHONE_ERROR before deleting queue item
      await Delivery.updateOne(
        { _id: queueItem.deliveryId, smsStatus: { $ne: SMSStatus.SENT } },
        {
          $set: {
            smsStatus:
              errorCode === 'APP_NOTIFICATION_NOT_CONFIRMED'
                ? SMSStatus.NOT_SENT
                : SMSStatus.PHONE_ERROR,
          },
        }
      );

      await SMSQueue.findByIdAndDelete(queueId);
    } else {
      // Reset to pending for retry
      await SMSQueue.findByIdAndUpdate(queueId, {
        status: SMS_QUEUE_STATUS.PENDING,
        retryCount: newRetryCount,
        errorCode,
        errorMessage,
      });
    }
  }

  /**
   * Process a batch of queue items
   */
  async processBatch(): Promise<ISMSQueueBatchResult> {
    const batch = await this.getNextBatch();

    if (batch.length === 0) {
      return {
        totalProcessed: 0,
        successCount: 0,
        failedCount: 0,
        results: [],
      };
    }

    const results: ISMSQueueBatchResult['results'] = [];
    let successCount = 0;
    let failedCount = 0;

    for (const item of batch) {
      if (!(await this.markAsProcessing([item._id.toString()]))) {
        continue;
      }
      try {
        const sendResult = await this.smsNotificationService.sendNotification(
          item.deliveryId.toString(),
          item.userId.toString()
        );

        if (sendResult.success || sendResult.errorCode === 'ALREADY_SENT') {
          await this.markAsCompleted(item._id.toString());
          successCount++;
          results.push({
            queueId: item._id.toString(),
            deliveryId: item.deliveryId.toString(),
            success: true,
          });
        } else {
          await this.markAsFailed(
            item._id.toString(),
            sendResult.errorCode,
            sendResult.errorMessage
          );
          failedCount++;
          results.push({
            queueId: item._id.toString(),
            deliveryId: item.deliveryId.toString(),
            success: false,
            errorMessage: sendResult.errorMessage,
          });
        }
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : 'Unknown error';
        Logger.error(`SMS Queue processing error ${errorMessage}`);
        await this.markAsFailed(item._id.toString(), 'PROCESSING_ERROR', errorMessage);
        failedCount++;
        results.push({
          queueId: item._id.toString(),
          deliveryId: item.deliveryId.toString(),
          success: false,
          errorMessage,
        });
      }
    }

    Logger.info('SMS Queue batch processed', {
      totalProcessed: results.length,
      successCount,
      failedCount,
    });

    return {
      totalProcessed: results.length,
      successCount,
      failedCount,
      results,
    };
  }

  /**
   * Get queue statistics
   */
  async getQueueStats(): Promise<ISMSQueueStats> {
    const [pending, processing, success, failed] = await Promise.all([
      SMSQueue.countDocuments({ status: SMS_QUEUE_STATUS.PENDING }),
      SMSQueue.countDocuments({ status: SMS_QUEUE_STATUS.PROCESSING }),
      SMSQueue.countDocuments({ status: SMS_QUEUE_STATUS.SUCCESS }),
      SMSQueue.countDocuments({ status: SMS_QUEUE_STATUS.FAILED }),
    ]);

    return { pending, processing, success, failed };
  }

  /**
   * Reset stuck processing items (items processing for more than 5 minutes)
   */
  async resetStuckItems(): Promise<number> {
    const fiveMinutesAgo = new Date(Date.now() - 5 * 60 * 1000);

    const result = await SMSQueue.updateMany(
      {
        status: SMS_QUEUE_STATUS.PROCESSING,
        updatedAt: { $lt: fiveMinutesAgo },
      },
      {
        $set: { status: SMS_QUEUE_STATUS.PENDING },
      }
    );

    if (result.modifiedCount > 0) {
      Logger.warn('Reset stuck SMS queue items', { count: result.modifiedCount });
    }

    return result.modifiedCount;
  }
}

export default new SMSQueueService();
