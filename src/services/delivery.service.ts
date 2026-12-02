import { createHash } from 'crypto';
import { FrequentCustomerChange } from '@/models/frequent-customer-change.model';
import { Delivery } from '@/models/delivery.model';
import { Route } from '@/models/route.model';
import { MoneyDelivery, MoneyDeliveryStatus } from '@/models/money-delivery.model';
import { Types, PipelineStage } from 'mongoose';
import { omitBy, isUndefined } from 'lodash';
import { CustomerService } from '@/services/customer.service';
import { CodeGeneratorService } from '@/services/code-generator.service';
import { SettingsService } from '@/services/settings.service';
import { UserService } from '@/services/user.service';
import { CustomerAddressHistoryService } from '@/services/customer-address-history.service';
import {
  IDeliveryCreateRequest,
  IDeliveryUpdateRequest,
  IDeliveryResponse,
  IDeliveryLeanPopulated,
  INextCodeResponse,
  IFrequentCustomer,
  ITodayDeliveryReport,
  ITodayDeliveryItem,
  IDeliveryPopulated,
  IGetListReportReturnDeliveryResponse,
  IGetListDeliveryInventoryRequest,
  IGetListDeliveryInventoryAboutHomeDeliveryResponse,
  InventoryType,
} from '@/types/delivery.type';
import {
  IReturnDeliveryResponse,
  IReturnDeliveryLeanPopulated,
} from '@/types/return-delivery.type';
import { ICustomer, Customer } from '@/models/customer.model';
import Logger from '@/utils/logger';
import { PaymentType, RouteType } from '@/types';
import { PAYMENT_TYPE } from '@/const/money-deliveries.const';
import { DELIVERY_IDENTIFIER_PARSE_PATTERN } from '@/utils/validation-patterns';
import { mergeNotes } from '@/utils/merge-notes';
import { EditHistoryEntity } from '@/models/edit-history.model';
import { EditHistoryService } from '@/services/edit-history.service';
import { MobileCustomerNotificationService } from '@/modules/mobile-customer/mobile-customer-notification.service';

type SuggestionInput = Pick<IFrequentCustomer, 'senderPhone' | 'senderName' | 'receiverPhone' | 'receiverName'> & {
  toRouteId: string;
};

function suggestionKey(station: string, row: SuggestionInput) {
  return createHash('sha256').update(JSON.stringify([
    station, row.senderPhone, row.senderName, row.receiverPhone, row.receiverName, row.toRouteId,
  ])).digest('hex');
}

export class DeliveryService {
  private customerService: CustomerService;
  private settingsService: SettingsService;
  private userService: UserService;
  private customerAddressHistoryService: CustomerAddressHistoryService;
  private editHistoryService: EditHistoryService;
  private mobileNotificationService: MobileCustomerNotificationService;

  constructor() {
    this.customerService = new CustomerService();
    this.settingsService = new SettingsService();
    this.userService = new UserService();
    this.customerAddressHistoryService = new CustomerAddressHistoryService();
    this.editHistoryService = new EditHistoryService();
    this.mobileNotificationService = new MobileCustomerNotificationService();
  }

  private async emitDeliveredNotificationSafely(deliveryId: string): Promise<void> {
    try {
      const delivery = await Delivery.findOne({
        _id: deliveryId,
        isReturn: true,
      })
        .select('_id fullCode sender receiver isReturn')
        .populate('sender', 'phone')
        .populate('receiver', 'phone')
        .lean();

      if (!delivery?.isReturn) {
        return;
      }

      const sender = delivery.sender as unknown as {
        phone?: string | null;
      };

      const receiver = delivery.receiver as unknown as {
        phone?: string | null;
      };

      const result = await this.mobileNotificationService.emitDeliveryEvent({
        eventCode: 'DELIVERED',
        deliveryId: String(delivery._id),
        fullCode: String(delivery.fullCode || ''),
        senderPhone: sender?.phone || null,
        receiverPhone: receiver?.phone || null,
      });

      Logger.debug('Đã xử lý thông báo giao hàng thành công', {
        deliveryId: String(delivery._id),
        fullCode: delivery.fullCode,
        status: result.status,
        created: result.created,
        duplicate: result.duplicate,
        failed: result.failed,
      });
    } catch (error) {
      /**
       * Đơn đã được trả thành công nên lỗi notification
       * không được rollback hoặc làm lỗi nghiệp vụ chính.
       */
      Logger.error('Không gửi được thông báo giao hàng thành công', {
        deliveryId,
        error: error instanceof Error ? error.message : error,
      });
    }
  }

  /**
   * Gọi ngay sau khi luồng trả hàng cập nhật:
   *
   * isReturn: true
   *
   * Có thể gọi lặp an toàn vì eventKey của notification
   * chống tạo thông báo DELIVERED trùng cho từng account.
   */
  async notifyDelivered(deliveryIds: string[]): Promise<void> {
    const validIds = [
      ...new Set(
        deliveryIds.map(id => String(id || '').trim()).filter(id => Types.ObjectId.isValid(id))
      ),
    ];

    if (validIds.length === 0) {
      return;
    }

    await Promise.allSettled(
      validIds.map(deliveryId => this.emitDeliveredNotificationSafely(deliveryId))
    );
  }

  private getAuditReferenceId(value: unknown): string | Types.ObjectId | null {
    if (value instanceof Types.ObjectId || typeof value === 'string') {
      return value;
    }

    if (value && typeof value === 'object' && '_id' in value) {
      const id = (value as { _id?: unknown })._id;

      if (id instanceof Types.ObjectId || typeof id === 'string') {
        return id;
      }
    }

    return null;
  }

  private getReferenceId(value: unknown): string {
    if (value instanceof Types.ObjectId) {
      return value.toHexString();
    }

    if (typeof value === 'string') {
      return value;
    }

    if (value && typeof value === 'object') {
      const reference = value as {
        _id?: unknown;
        id?: unknown;
      };

      const id = reference._id ?? reference.id;

      if (id instanceof Types.ObjectId) {
        return id.toHexString();
      }

      if (typeof id === 'string') {
        return id;
      }
    }

    return '';
  }

  private async buildDeliveryEditSnapshot(delivery: unknown): Promise<Record<string, unknown>> {
    const document = delivery as {
      toObject?: () => Record<string, unknown>;
    };

    const raw =
      typeof document.toObject === 'function'
        ? document.toObject()
        : { ...(delivery as Record<string, unknown>) };

    const senderId = this.getReferenceId(raw.sender);
    const receiverId = this.getReferenceId(raw.receiver);

    const [sender, receiver] = await Promise.all([
      senderId ? Customer.findById(senderId).select('phone').lean() : null,

      receiverId ? Customer.findById(receiverId).select('phone').lean() : null,
    ]);

    return {
      ...raw,

      // Luôn lưu ID thay vì object populate.
      sender: senderId,
      receiver: receiverId,
      fromRoute: this.getReferenceId(raw.fromRoute),
      toRoute: this.getReferenceId(raw.toRoute),

      senderPhone: sender?.phone,
      receiverPhone: receiver?.phone,
    };
  }

  private async createDeliveryEditHistorySafely(
    deliveryId: string,
    userId: string,
    before: Record<string, unknown>,
    after: Record<string, unknown>
  ): Promise<void> {
    try {
      await this.editHistoryService.createEditHistory({
        entityType: EditHistoryEntity.DELIVERY,
        entityId: deliveryId,
        editedBy: userId,
        before,
        after,
      });
    } catch (error) {
      Logger.error('CRITICAL: Delivery updated but edit history creation failed', {
        deliveryId,
        userId,
        error: error instanceof Error ? error.message : error,
      });
    }
  }

  private getVietnamTodayRangeUTC(): { startOfDay: Date; nextDay: Date } {
    const now = new Date();

    // Convert hiện tại UTC -> giờ Việt Nam bằng cách cộng 7 tiếng
    const vietnamNow = new Date(now.getTime() + 7 * 60 * 60 * 1000);

    const year = vietnamNow.getUTCFullYear();
    const month = vietnamNow.getUTCMonth();
    const date = vietnamNow.getUTCDate();

    // 00:00 VN = 17:00 UTC ngày hôm trước
    const startOfDay = new Date(Date.UTC(year, month, date, -7, 0, 0, 0));

    // 00:00 VN ngày mai = 17:00 UTC ngày hiện tại
    const nextDay = new Date(Date.UTC(year, month, date + 1, -7, 0, 0, 0));

    return { startOfDay, nextDay };
  }

  /**
   * Validate itemCost against shipping rates
   */
  private async validateItemCost(itemValue: number, itemCost: number): Promise<void> {
    try {
      const shippingRates = await this.settingsService.getShippingRates();

      if (!shippingRates || !Array.isArray(shippingRates) || shippingRates.length === 0) {
        throw new Error('Shipping rate configuration not found. Please contact administrator.');
      }

      // Find the applicable shipping rate for the item value
      const applicableRate = shippingRates.find(
        rate => itemValue >= rate.fromAmount && itemValue <= rate.toAmount
      );

      if (!applicableRate) {
        throw new Error(
          `No shipping rate found for item value ${itemValue.toLocaleString()} VND. Please check the item value.`
        );
      }

      let expectedCost: number;
      let errorMessage: string;

      if (applicableRate.regularShippingFeeUnit === '%') {
        // Percentage-based fee
        expectedCost = Math.round(itemValue * (applicableRate.regularShippingFee / 100));
        errorMessage = `Invalid item cost. Expected: ${applicableRate.regularShippingFee}% of item value (${expectedCost.toLocaleString()} VND), but received: ${itemCost.toLocaleString()} VND. Please correct the item cost.`;
      } else {
        // Fixed fee
        expectedCost = applicableRate.regularShippingFee;
        errorMessage = `Invalid item cost. Expected: ${expectedCost.toLocaleString()} VND, but received: ${itemCost.toLocaleString()} VND. Please correct the item cost.`;
      }

      if (itemCost !== expectedCost) {
        throw new Error(errorMessage);
      }

      Logger.debug('ItemCost validation successful', {
        itemValue,
        itemCost,
        expectedCost,
        feeType: applicableRate.regularShippingFeeUnit,
      });
    } catch (error) {
      Logger.error('ItemCost validation failed', {
        error: error instanceof Error ? error.message : error,
        itemValue,
        itemCost,
      });
      throw error;
    }
  }

  /**
   * Type assertion helper for lean populated delivery objects
   */
  private toPopulatedDeliveryLean(delivery: unknown): IDeliveryLeanPopulated {
    return delivery as IDeliveryLeanPopulated;
  }

  /**
   * Type assertion helper for lean populated return delivery objects
   */
  private toPopulatedReturnDeliveryLean(returnDelivery: unknown): IReturnDeliveryLeanPopulated[] {
    return returnDelivery as IReturnDeliveryLeanPopulated[];
  }

  /**
   * Transform pre-populated lean delivery to IDeliveryResponse (optimized)
   */
  private transformDeliveryToResponseOptimized(
    delivery: IDeliveryLeanPopulated
  ): IDeliveryResponse {
    return {
      id: delivery._id,
      code: delivery.code,
      fullCode: delivery.fullCode,
      subCode: delivery.subCode,
      sender: {
        id: delivery.sender._id,
        name: delivery.senderName,
        phone: delivery.sender.phone,
        fromRouteId: delivery.sender.routeId?.toString(),
        bank: delivery.sender.bankId
          ? {
              id: delivery.sender.bankId._id,
              name: delivery.sender.bankId.name,
              bankName: delivery.sender.bankId.bankName,
              bankAccount: delivery.sender.bankId.bankAccount,
              bankBranch: delivery.sender.bankId.bankBranch,
              bankAddress: delivery.sender.bankId.bankAddress,
            }
          : undefined,
        createdAt: delivery.sender.createdAt,
        updatedAt: delivery.sender.updatedAt,
      },
      receiver: {
        id: delivery.receiver._id,
        name: delivery.receiverName,
        phone: delivery.receiver.phone,
        toRouteId: delivery.receiver.routeId?.toString(),
        createdAt: delivery.receiver.createdAt,
        updatedAt: delivery.receiver.updatedAt,
      },
      fromRoute: {
        id: delivery.fromRoute._id,
        code: delivery.fromRoute.code,
        name: delivery.fromRoute.name,
        address: delivery.fromRoute.address,
        phone: delivery.fromRoute.phone,
        type: delivery.fromRoute.type ?? RouteType.OWNED,
      },
      toRoute: {
        id: delivery.toRoute._id,
        code: delivery.toRoute.code,
        name: delivery.toRoute.name,
        address: delivery.toRoute.address,
        phone: delivery.toRoute.phone,
        type: delivery.toRoute.type ?? RouteType.OWNED,
      },
      name: delivery.name,
      nameProductAndAdditionalInformation: delivery.nameProductAndAdditionalInformation,
      quantity: delivery.quantity,
      cost: delivery.cost,
      homeDelivery: delivery.homeDelivery,
      homeDeliveryCost: delivery.homeDeliveryCost,
      carryCost: delivery.carryCost,
      homeDeliveryCostTotal: delivery.homeDeliveryCostTotal,
      vehicleType: delivery.vehicleType,
      itemValue: delivery.itemValue,
      itemCost: delivery.itemCost,
      collectCost: delivery.collectCost,
      collectForCustomer: delivery.collectForCustomer,
      collectForCustomerCost: delivery.collectForCustomerCost,
      collectForCustomerNote: delivery.collectForCustomerNote,
      details: delivery.details,
      notes: delivery.notes,
      totalCost: delivery.totalCost,
      actualRevenue: delivery.actualRevenue,
      paymentType: delivery.paymentType,
      createdByUser: delivery.createdByUser.name,
      isFree: delivery.isFree,
      isReturn: delivery.isReturn,
      smsStatus: delivery.smsStatus,
      createdAt: delivery.createdAt,
      updatedAt: delivery.updatedAt,
    };
  }

  /**
   * Create a new delivery
   */
  async createDelivery(data: IDeliveryCreateRequest, userId: string): Promise<IDeliveryResponse> {
    // Get user's ACTIVE selected route as fromRoute.
    const selectedRouteId = await this.userService.getUserSelectedRouteId(userId);

    /**
     * Validate routes BEFORE creating/updating Customer records.
     * This avoids partial side effects when a request targets a deleted route.
     */
    const [fromRoute, toRoute] = await Promise.all([
      Route.findOne({
        _id: selectedRouteId,
        isDeleted: { $ne: true },
      }),
      Route.findOne({
        _id: data.toRouteId,
        isDeleted: { $ne: true },
      }),
    ]);

    if (!fromRoute) {
      throw new Error('User selected route not found or inactive');
    }
    if (!toRoute) {
      throw new Error('To route not found or inactive');
    }

    // Only mutate customer data after route validation succeeds.
    const sender = await this.customerService.findOrCreateCustomer(
      data.senderPhone,
      data.senderName,
      selectedRouteId
    );
    const receiver = await this.customerService.findOrCreateCustomer(
      data.receiverPhone,
      data.receiverName,
      data.toRouteId
    );

    // Generate delivery code with new system
    const codeData = await CodeGeneratorService.generateNextCode(data.toRouteId, selectedRouteId);

    // Create delivery
    const delivery = new Delivery({
      code: codeData.code,
      fullCode: codeData.fullCode,
      subCode: codeData.subCode,
      sender: sender._id,
      senderName: data.senderName,
      receiver: receiver._id,
      receiverName: data.receiverName,
      fromRoute: selectedRouteId,
      toRoute: data.toRouteId,
      name: data.name,
      nameProductAndAdditionalInformation: data.nameProductAndAdditionalInformation,
      quantity: data.quantity || 1,
      cost: data.cost,
      homeDelivery: data.homeDelivery,
      homeDeliveryCost: data.homeDeliveryCost,
      carryCost: data.carryCost,
      vehicleType: data.vehicleType,
      itemValue: data.itemValue,
      itemCost: data.itemCost,
      collectCost: data.collectCost,
      collectForCustomer: data.collectForCustomer,
      collectForCustomerCost: data.collectForCustomerCost,
      collectForCustomerNote: data.collectForCustomerNote,
      details: data.details,
      notes: data.notes,
      paymentType: data.paymentType,
      createdByUser: userId,
    });

    await delivery.save();

    /**
     * Thông báo nghiệp vụ tạo vận đơn được gửi riêng cho:
     * - tài khoản người gửi;
     * - tài khoản người nhận.
     *
     * Lỗi notification không được làm thất bại nghiệp vụ tạo đơn.
     */
    try {
      await this.mobileNotificationService.emitDeliveryEvent({
        eventCode: 'CREATED',
        deliveryId: String(delivery._id),
        fullCode: delivery.fullCode,
        senderPhone: data.senderPhone,
        receiverPhone: data.receiverPhone,
      });
    } catch (error) {
      Logger.error('Không gửi được thông báo tạo vận đơn', {
        deliveryId: String(delivery._id),
        fullCode: delivery.fullCode,
        error: error instanceof Error ? error.message : error,
      });
    }

    // Auto-create address history if homeDelivery exists
    if (delivery.homeDelivery && delivery.homeDelivery.trim() !== '') {
      try {
        await this.customerAddressHistoryService.createFromDelivery(delivery);
      } catch (error) {
        // Log error but don't fail delivery creation
        Logger.warn('Failed to create address history', {
          deliveryId: delivery._id,
          error: error instanceof Error ? error.message : error,
        });
      }
    }

    // Query the saved delivery with populate and lean
    const populatedDelivery = await Delivery.findById(delivery._id)
      .populate([
        {
          path: 'sender',
          select: '_id phone routeId createdAt updatedAt',
          populate: {
            path: 'bankId',
            select: '_id name bankName bankAccount bankBranch bankAddress',
          },
        },
        { path: 'receiver', select: '_id phone routeId createdAt updatedAt' },
        { path: 'fromRoute', select: '_id code name address phone' },
        { path: 'toRoute', select: '_id code name address phone' },
        { path: 'createdByUser', select: '_id username name' },
      ])
      .lean();

    if (!populatedDelivery) {
      throw new Error('Failed to retrieve created delivery');
    }

    return this.transformDeliveryToResponseOptimized(
      this.toPopulatedDeliveryLean(populatedDelivery)
    );
  }

  /**
   * Update delivery by ID
   */
  async updateDelivery(
    id: string,
    data: IDeliveryUpdateRequest,
    userId: string
  ): Promise<IDeliveryResponse> {
    const delivery = await Delivery.findById(id);
    if (!delivery) {
      throw new Error('Delivery not found');
    }

    const beforeSnapshot = await this.buildDeliveryEditSnapshot(delivery);

    if (delivery.isReturn) {
      const allowedFieldsAfterReturn = ['notes'];

      const invalidFields = Object.keys(data).filter(
        key =>
          !allowedFieldsAfterReturn.includes(key) &&
          data[key as keyof IDeliveryUpdateRequest] !== undefined
      );

      if (invalidFields.length > 0) {
        throw new Error('Đơn hàng đã trả. Chỉ được sửa ghi chú');
      }

      const newNote = mergeNotes(delivery.notes, data.notes);

      const updatedDelivery = await Delivery.findByIdAndUpdate(
        id,
        {
          $set: {
            notes: newNote,
            updatedAt: new Date(),
          },
        },
        {
          new: true,
          runValidators: true,
        }
      )
        .populate([
          {
            path: 'sender',
            select: '_id phone routeId createdAt updatedAt',
            populate: {
              path: 'bankId',
              select: '_id name bankName bankAccount bankBranch bankAddress',
            },
          },
          { path: 'receiver', select: '_id phone routeId createdAt updatedAt' },
          { path: 'fromRoute', select: '_id code name address phone' },
          { path: 'toRoute', select: '_id code name address phone' },
          { path: 'createdByUser', select: '_id username name' },
        ])
        .lean();

      if (!updatedDelivery) {
        throw new Error('Delivery not found');
      }

      const afterSnapshot = await this.buildDeliveryEditSnapshot(updatedDelivery);

      await this.createDeliveryEditHistorySafely(id, userId, beforeSnapshot, afterSnapshot);

      return this.transformDeliveryToResponseOptimized(
        this.toPopulatedDeliveryLean(updatedDelivery)
      );
    }

    const userSelectedRouteId = await this.userService.getUserSelectedRouteId(userId);
    if (delivery.fromRoute.toString() !== userSelectedRouteId.toString()) {
      throw new Error('Chỉ trạm tạo đơn mới được phép sửa đơn hàng');
    }

    const updateData: Record<string, unknown> = {};

    /**
     * Validate a newly selected destination route before any Customer mutation.
     * Existing historical toRoute is left untouched when toRouteId is not changed.
     */
    if (data.toRouteId !== undefined) {
      const toRoute = await Route.findOne({
        _id: data.toRouteId,
        isDeleted: { $ne: true },
      });

      if (!toRoute) {
        throw new Error('To route not found or inactive');
      }

      updateData.toRoute = data.toRouteId;
    }

    if (data.senderName !== undefined || data.senderPhone !== undefined) {
      const senderName = data.senderName ?? delivery.senderName;
      const senderPhone = data.senderPhone ?? String(beforeSnapshot.senderPhone ?? '');

      const sender = await this.customerService.findOrCreateCustomer(
        senderPhone,
        senderName,
        userSelectedRouteId
      );

      updateData.sender = sender.id;

      if (data.senderName) {
        updateData.senderName = data.senderName;
      }
    } else {
      updateData.sender = delivery.sender;
    }

    if (data.receiverName !== undefined || data.receiverPhone !== undefined) {
      const receiverName = data.receiverName ?? delivery.receiverName;
      const receiverPhone = data.receiverPhone ?? String(beforeSnapshot.receiverPhone ?? '');

      const receiver = await this.customerService.findOrCreateCustomer(
        receiverPhone,
        receiverName,
        data.toRouteId || delivery.toRoute.toString()
      );

      updateData.receiver = receiver.id;

      if (data.receiverName) {
        updateData.receiverName = data.receiverName;
      }
    } else {
      updateData.receiver = delivery.receiver;
    }

    const newNote = mergeNotes(delivery.notes, data.notes);

    const optionalFieldsUpdate = omitBy(
      {
        name: data.name,
        nameProductAndAdditionalInformation: data.nameProductAndAdditionalInformation,
        quantity: data.quantity,
        cost: data.cost,
        homeDelivery: data.homeDelivery,
        homeDeliveryCost: data.homeDeliveryCost,
        carryCost: data.carryCost,
        vehicleType: data.vehicleType,
        itemValue: data.itemValue,
        itemCost: data.itemCost,
        collectCost: data.collectCost,
        collectForCustomer: data.collectForCustomer,
        collectForCustomerCost: data.collectForCustomerCost,
        collectForCustomerNote: data.notes || data.collectForCustomerNote || null,
        details: data.details,
        notes: newNote,
        paymentType: data.paymentType,
        isFree: data.isFree,
      },
      isUndefined
    );

    Object.assign(updateData, optionalFieldsUpdate);

    const updatedDelivery = await Delivery.findOneAndUpdate(
      {
        _id: id,
        isReturn: { $ne: true },
      },
      {
        $set: updateData,
      },
      {
        new: true,
        runValidators: true,
      }
    )
      .populate([
        {
          path: 'sender',
          select: '_id phone routeId createdAt updatedAt',
          populate: {
            path: 'bankId',
            select: '_id name bankName bankAccount bankBranch bankAddress',
          },
        },
        { path: 'receiver', select: '_id phone routeId createdAt updatedAt' },
        { path: 'fromRoute', select: '_id code name address phone' },
        { path: 'toRoute', select: '_id code name address phone' },
        { path: 'createdByUser', select: '_id username name' },
      ])
      .lean();

    if (!updatedDelivery) {
      throw new Error('Đơn hàng đã trả hoặc đang được xử lý trả hàng, vui lòng tải lại');
    }

    const afterSnapshot = await this.buildDeliveryEditSnapshot(updatedDelivery);

    await this.createDeliveryEditHistorySafely(id, userId, beforeSnapshot, afterSnapshot);

    return this.transformDeliveryToResponseOptimized(this.toPopulatedDeliveryLean(updatedDelivery));
  }

  /**
   * Get delivery by ID
   */
  async getDeliveryById(id: string): Promise<IDeliveryResponse | null> {
    try {
      const delivery = await Delivery.findById(id)
        .populate([
          {
            path: 'sender',
            select: '_id phone routeId createdAt updatedAt',
            populate: {
              path: 'bankId',
              select: '_id name bankName bankAccount bankBranch bankAddress',
            },
          },
          { path: 'receiver', select: '_id phone routeId createdAt updatedAt' },
          { path: 'fromRoute', select: '_id code name address phone createdAt updatedAt' },
          { path: 'toRoute', select: '_id code name address phone createdAt updatedAt' },
          { path: 'createdByUser', select: '_id username name' },
        ])
        .lean();

      if (!delivery) {
        return null;
      }

      return this.transformDeliveryToResponseOptimized(this.toPopulatedDeliveryLean(delivery));
    } catch (error) {
      return null;
    }
  }

  /**
   * Get delivery by ID with full population for PDF generation
   */
  async getDeliveryByIdWithPopulation(id: string): Promise<IDeliveryPopulated | null> {
    try {
      const delivery = await Delivery.findById(id).populate([
        { path: 'sender', model: 'Customer' },
        { path: 'receiver', model: 'Customer' },
        { path: 'fromRoute', model: 'Route' },
        { path: 'toRoute', model: 'Route' },
      ]);

      if (!delivery) {
        return null;
      }

      return delivery as unknown as IDeliveryPopulated;
    } catch (error) {
      Logger.error('Failed to get delivery with population', {
        error: error instanceof Error ? error.message : error,
        deliveryId: id,
      });
      return null;
    }
  }

  /**
   * Get all deliveries
   */
  async getAllDeliveries(): Promise<IDeliveryResponse[]> {
    try {
      const deliveries = await Delivery.find({})
        .populate([
          {
            path: 'sender',
            select: '_id name phone routeId createdAt updatedAt',
            populate: {
              path: 'bankId',
              select: '_id name bankName bankAccount bankBranch bankAddress',
            },
          },
          { path: 'receiver', select: '_id name phone routeId createdAt updatedAt' },
          { path: 'fromRoute', select: '_id code name address phone createdAt updatedAt' },
          { path: 'toRoute', select: '_id code name address phone createdAt updatedAt' },
          { path: 'createdByUser', select: '_id username name' },
        ])
        .sort({ createdAt: -1 })
        .lean();

      return deliveries.map(delivery =>
        this.transformDeliveryToResponseOptimized(this.toPopulatedDeliveryLean(delivery))
      );
    } catch (error) {
      throw new Error('Failed to fetch deliveries');
    }
  }

  async deleteDelivery(id: string): Promise<void> {
    const delivery = await Delivery.findById(id);
    if (!delivery) {
      throw new Error('Delivery not found');
    }

    await Delivery.findByIdAndDelete(id);
  }

  async getRelatedDeliveriesBySender(senderName: string): Promise<IDeliveryResponse[]> {
    try {
      // Find all customers with the given name (case-insensitive)
      const senders = await this.customerService.findCustomersByName(senderName);

      if (senders.length === 0) {
        return [];
      }

      // Get sender IDs
      const senderIds = senders.map((sender: ICustomer) => sender._id.toString());

      // Find all deliveries by these senders with populated data
      const deliveries = await Delivery.find({
        sender: { $in: senderIds },
      })
        .populate([
          {
            path: 'sender',
            select: '_id name phone routeId createdAt updatedAt',
            populate: {
              path: 'bankId',
              select: '_id name bankName bankAccount bankBranch bankAddress',
            },
          },
          { path: 'receiver', select: '_id name phone routeId createdAt updatedAt' },
          { path: 'fromRoute', select: '_id code name address phone createdAt updatedAt' },
          { path: 'toRoute', select: '_id code name address phone createdAt updatedAt' },
          { path: 'createdByUser', select: '_id username name' },
        ])
        .sort({ createdAt: -1 })
        .lean();

      if (deliveries.length === 0) {
        return [];
      }

      // Transform to response format
      const deliveryResponses = deliveries.map(delivery =>
        this.transformDeliveryToResponseOptimized(this.toPopulatedDeliveryLean(delivery))
      );

      // Filter unique combinations of receiverName, receiverPhone, fromRoute and toRoute
      const uniqueDeliveries: IDeliveryResponse[] = [];
      const seenCombinations = new Set<string>();

      for (const delivery of deliveryResponses) {
        const combination = `${delivery.receiver.name}|${delivery.receiver.phone}|${delivery.fromRoute.code}|${delivery.toRoute.code}`;

        if (!seenCombinations.has(combination)) {
          seenCombinations.add(combination);
          uniqueDeliveries.push(delivery);
        }
      }

      return uniqueDeliveries;
    } catch (error) {
      throw new Error(
        `Failed to fetch related deliveries: ${error instanceof Error ? error.message : 'Unexpected error occurred'}`
      );
    }
  }

  /**
   * Get next delivery code for a specific route
   * fromRouteId is taken from user's selectedRouteId
   */
  async getNextCode(toRouteId: string, userId: string): Promise<INextCodeResponse> {
    // Get user's selected route as fromRoute
    const selectedRouteId = await this.userService.getUserSelectedRouteId(userId);

    // Validate routes exist
    const [toRoute, fromRoute] = await Promise.all([
      Route.findOne({
        _id: toRouteId,
        isDeleted: { $ne: true },
      }),
      Route.findOne({
        _id: selectedRouteId,
        isDeleted: { $ne: true },
      }),
    ]);

    if (!toRoute) {
      throw new Error('To route not found');
    }
    if (!fromRoute) {
      throw new Error('User selected route not found');
    }

    // Get next code preview
    const codeData = await CodeGeneratorService.getNextCodePreview(toRouteId, selectedRouteId);

    return {
      nextCode: codeData.code,
      fullCode: codeData.fullCode,
      subCode: codeData.subCode,
      toRoute: {
        id: toRoute._id.toString(),
        code: toRoute.code,
        name: toRoute.name,
        address: toRoute.address,
        type: toRoute.type ?? RouteType.OWNED,
      },
      fromRoute: {
        id: fromRoute._id.toString(),
        code: fromRoute.code,
        name: fromRoute.name,
        address: fromRoute.address,
        type: fromRoute.type ?? RouteType.OWNED,
      },
    };
  }

  /**
   * Get delivery by code and route combination
   * @param deliveryIdentifier - Format: codeFromRouteToRoute (e.g., 0907250001T4T1)
   */
  async getDeliveryByCode(deliveryIdentifier: string): Promise<IDeliveryResponse | null> {
    // Parse delivery identifier
    const parsed = this.parseDeliveryIdentifier(deliveryIdentifier);
    if (!parsed) {
      throw new Error(
        'Invalid delivery identifier format. Expected: codeFromRouteToRoute (e.g., 0907250001T4T1)'
      );
    }

    const { code, fromRouteCode, toRouteCode } = parsed;

    // Find routes by code
    const fromRoute = await Route.findOne({ code: fromRouteCode });
    if (!fromRoute) {
      throw new Error(`From route with code ${fromRouteCode} not found`);
    }

    const toRoute = await Route.findOne({ code: toRouteCode });
    if (!toRoute) {
      throw new Error(`To route with code ${toRouteCode} not found`);
    }

    // Find delivery by code and routes
    const delivery = await Delivery.findOne({
      code: code,
      fromRoute: fromRoute._id,
      toRoute: toRoute._id,
    })
      .populate([
        { path: 'sender', select: '_id name phone routeId createdAt updatedAt' },
        { path: 'receiver', select: '_id name phone routeId createdAt updatedAt' },
        { path: 'fromRoute', select: '_id code name address phone' },
        { path: 'toRoute', select: '_id code name address phone' },
        { path: 'createdByUser', select: '_id username' },
      ])
      .lean();

    if (!delivery) {
      return null;
    }

    return this.transformDeliveryToResponseOptimized(this.toPopulatedDeliveryLean(delivery));
  }

  /**
   * Get delivery by fullCode using user's selected route as fromRoute
   * @param fullCode - The delivery full code (e.g., 0907250001T4T1)
   * @param userId - The user ID to get selectedRouteId from
   */
  async getDeliveryByFullCodeFromUserRoute(
    fullCode: string,
    userId: string
  ): Promise<IDeliveryResponse | null> {
    // Parse fullCode to get code and route codes
    const parsed = this.parseDeliveryIdentifier(fullCode);
    if (!parsed) {
      throw new Error(
        'Invalid delivery identifier format. Expected: codeFromRouteToRoute (e.g., 0907250001T4T1)'
      );
    }

    const { fromRouteCode } = parsed;

    // Get user's selected route information
    const userRouteInfo = await this.userService.getUserSelectedRoute(userId);

    // Get user's selected route to compare with parsed fromRouteCode
    const userSelectedRoute = await Route.findById(userRouteInfo.selectedRouteId).select('code');
    if (!userSelectedRoute) {
      throw new Error('User selected route not found');
    }

    // Verify that the fromRoute in fullCode matches user's selected route
    if (userSelectedRoute.code !== fromRouteCode) {
      return null; // User can only access deliveries from their selected route
    }

    // Find delivery by fullCode
    const delivery = await Delivery.findOne({
      fullCode: fullCode,
      fromRoute: userRouteInfo.selectedRouteId,
    })
      .populate([
        {
          path: 'sender',
          select: '_id name phone bankId',
          populate: {
            path: 'bankId',
            select: '_id name bankName bankAccount bankBranch bankAddress',
          },
        },
        { path: 'receiver', select: '_id name phone' },
        { path: 'fromRoute', select: '_id code name address phone' },
        { path: 'toRoute', select: '_id code name address phone' },
        { path: 'createdByUser', select: '_id username name' },
      ])
      .lean();

    if (!delivery) {
      return null;
    }

    return this.transformDeliveryToResponseOptimized(this.toPopulatedDeliveryLean(delivery));
  }

  async getDeliveryByFullCodeForTransfer(
    fullCode: string,
    userId: string
  ): Promise<IDeliveryResponse | null> {
    const normalizedFullCode = fullCode.trim().toUpperCase();

    const parsed = this.parseDeliveryIdentifier(normalizedFullCode);
    if (!parsed) {
      throw new Error(
        'Invalid delivery identifier format. Expected: codeFromRouteToRoute (e.g., 0907250001T4T1)'
      );
    }

    const { fromRouteCode, toRouteCode } = parsed;

    const userRouteInfo = await this.userService.getUserSelectedRoute(userId);

    const userSelectedRoute = await Route.findById(userRouteInfo.selectedRouteId).select('code');
    if (!userSelectedRoute) {
      throw new Error('User selected route not found');
    }

    const isRelatedRoute =
      userSelectedRoute.code === fromRouteCode || userSelectedRoute.code === toRouteCode;

    if (!isRelatedRoute) {
      return null;
    }

    const delivery = await Delivery.findOne({
      fullCode: normalizedFullCode,
      $or: [
        { fromRoute: userRouteInfo.selectedRouteId },
        { toRoute: userRouteInfo.selectedRouteId },
      ],
    })
      .populate([
        {
          path: 'sender',
          select: '_id name phone bankId',
          populate: {
            path: 'bankId',
            select: '_id name bankName bankAccount bankBranch bankAddress',
          },
        },
        { path: 'receiver', select: '_id name phone' },
        { path: 'fromRoute', select: '_id code name address phone' },
        { path: 'toRoute', select: '_id code name address phone' },
        { path: 'createdByUser', select: '_id username name' },
      ])
      .lean();

    if (!delivery) {
      return null;
    }

    if (delivery.isReturn) {
      throw new Error('Mã hàng đã trả, không được phép chuyển mã');
    }

    return this.transformDeliveryToResponseOptimized(this.toPopulatedDeliveryLean(delivery));
  }

  /**
   * Parse delivery identifier to extract code and route codes
   * @param deliveryIdentifier - Format: codeFromRouteToRoute (e.g., 0907250001T4T1)
   */
  private parseDeliveryIdentifier(
    deliveryIdentifier: string
  ): { code: string; fromRouteCode: string; toRouteCode: string } | null {
    const match = deliveryIdentifier.match(DELIVERY_IDENTIFIER_PARSE_PATTERN);

    if (!match) {
      return null;
    }

    const [, code, fromRouteCode, , toRouteCode] = match;

    // Validate code format
    if (!CodeGeneratorService.validateCodeFormat(code)) {
      return null;
    }

    return {
      code,
      fromRouteCode,
      toRouteCode,
    };
  }

  async getFrequentCustomers(
    senderIdentifier: string,
    userId: string
  ): Promise<IFrequentCustomer[]> {
    const station = await this.userService.getUserSelectedRouteId(userId);
    return this.listSuggestions(senderIdentifier, station);
  }

  async changeSuggestion(userId: string, phone: string, key: string, revision: string, replacement: SuggestionInput | null) {
    const station = await this.userService.getUserSelectedRouteId(userId);
    const rows = await this.listSuggestions(phone, station);
    if (!rows.some(row => row.id === key && row.revision === revision)) return 409;
    if (replacement) {
      if (replacement.toRouteId === station || !await Route.exists({
        _id: replacement.toRouteId, isDeleted: { $ne: true },
      })) return 400;
      if (suggestionKey(station, replacement) === key) return 200;
    }
    // The deterministic primary key permits only one change to the same revision.
    const id = createHash('sha256').update(key + ':' + revision).digest('hex');
    // Keep dependent edits ordered even when requests run within one millisecond.
    const phones = replacement ? [phone, replacement.senderPhone] : [phone];
    const latest = await FrequentCustomerChange.findOne({
      station, $or: [{ oldPhone: { $in: phones } }, { 'replacement.senderPhone': { $in: phones } }],
    }).sort({ changedAt: -1 }).select('changedAt').lean();
    const changedAt = new Date(Math.max(Date.now(), (latest?.changedAt.getTime() ?? 0) + 1));
    try {
      await FrequentCustomerChange.create({
        _id: id, station, oldPhone: phone, oldKey: key, changedAt, replacement,
      });
    } catch (error) {
      if ((error as { code?: number }).code === 11000) return 409;
      throw error;
    }
    return 200;
  }

  private async listSuggestions(senderIdentifier: string, userSelectedRouteId: string): Promise<IFrequentCustomer[]> {
    try {
      const changes = await FrequentCustomerChange.find({
        station: userSelectedRouteId,
        $or: [{ oldPhone: senderIdentifier }, { 'replacement.senderPhone': senderIdentifier }],
      }).sort({ changedAt: 1, _id: 1 }).lean();
      // Find sender by phone
      const sender = await Customer.findOne({
        phone: senderIdentifier,
      }).lean();

      const pipeline: PipelineStage[] = [
        // Match deliveries from this sender and current selected route
        {
          $match: {
            sender: sender?._id,
            fromRoute: new Types.ObjectId(userSelectedRouteId),
          },
        },

        // Most recent first
        {
          $sort: { createdAt: -1 },
        },

        // Lookup receiver to get phone
        {
          $lookup: {
            from: 'customers',
            localField: 'receiver',
            foreignField: '_id',
            as: 'receiverData',
          },
        },
        {
          $unwind: '$receiverData',
        },

        // Lookup destination route
        {
          $lookup: {
            from: 'routes',
            localField: 'toRoute',
            foreignField: '_id',
            as: 'toRouteData',
          },
        },
        {
          $unwind: '$toRouteData',
        },

        /**
         * Frequent customers are used for creating NEW deliveries.
         *
         * Do not return destinations that have been soft-deleted.
         *
         * $ne: true is intentional:
         * - isDeleted: false  => included
         * - missing isDeleted => included (legacy route)
         * - isDeleted: true   => excluded
         */
        {
          $match: {
            'toRouteData.isDeleted': { $ne: true },
          },
        },

        // Group unique combination:
        // senderName + receiverName + receiver phone + destination route
        {
          $group: {
            _id: {
              senderName: '$senderName',
              receiverName: '$receiverName',
              receiverPhone: '$receiverData.phone',
              toRoute: '$toRoute',
            },
            firstDeliveryDate: { $first: '$createdAt' },
            toRouteData: { $first: '$toRouteData' },
          },
        },

        // Most recently used combinations first
        {
          $sort: { firstDeliveryDate: -1 },
        },

        {
          $limit: 100 + changes.length,
        },

        {
          $project: {
            _id: 1,
            senderName: '$_id.senderName',
            receiverName: '$_id.receiverName',
            receiverPhone: '$_id.receiverPhone',
            toRoute: {
              id: { $toString: '$_id.toRoute' },
              code: '$toRouteData.code',
              name: '$toRouteData.name',
              address: '$toRouteData.address',
            },
          },
        },
      ];

      const results = sender ? await Delivery.aggregate(pipeline) : [];
      const suggestions = new Map<string, IFrequentCustomer>();
      // Insert oldest first so a correction can move an existing destination to the top.
      for (const row of results.reverse()) {
        const id = suggestionKey(userSelectedRouteId, { ...row, senderPhone: senderIdentifier, toRouteId: row.toRoute.id });
        suggestions.set(id, {
          id, revision: 'history', senderName: row.senderName, senderPhone: senderIdentifier,
          receiverName: row.receiverName, receiverPhone: row.receiverPhone, toRoute: row.toRoute,
        });
      }
      const routeIds = changes.flatMap(change => change.replacement ? [change.replacement.toRouteId] : []);
      const routes = routeIds.length ? await Route.find({ _id: { $in: routeIds }, isDeleted: { $ne: true } })
        .select('name code address').lean() : [];
      const destinations = new Map(routes.map(route => [String(route._id), route] as const));
      for (const change of changes) {
        suggestions.delete(change.oldKey);
        const next = change.replacement;
        if (!next || next.senderPhone !== senderIdentifier) continue;
        const route = destinations.get(next.toRouteId);
        if (!route) continue;
        const id = suggestionKey(userSelectedRouteId, next);
        suggestions.delete(id);
        suggestions.set(id, {
          id, revision: change._id, senderName: next.senderName, senderPhone: next.senderPhone,
          receiverName: next.receiverName, receiverPhone: next.receiverPhone,
          toRoute: { id: next.toRouteId, code: route.code, name: route.name },
        });
      }
      const frequentCustomers = [...suggestions.values()].reverse().slice(0, 100);

      Logger.debug('Frequent customers retrieved for delivery', {
        senderIdentifier,
        count: frequentCustomers.length,
        userSelectedRouteId,
      });

      return frequentCustomers;
    } catch (error) {
      Logger.error('Failed to get frequent customers', {
        error: error instanceof Error ? error.message : error,
        senderIdentifier,
      });

      throw new Error('Failed to get frequent customers');
    }
  }

  /**
   * Get cost report for deliveries with date range filtering (max 30 days)
   */
  async getCostReport(
    userId: string,
    startDate: Date,
    endDate: Date
  ): Promise<ITodayDeliveryReport> {
    try {
      const userRouteInfo = await this.userService.getUserSelectedRoute(userId);
      const selectedRouteId = userRouteInfo.selectedRouteId;

      const fromRoute = await Route.findById(selectedRouteId).lean();
      if (!fromRoute) {
        throw new Error('Selected route not found');
      }

      // startDate and endDate are already in UTC (converted from Vietnam timezone in schema)
      const pipeline: PipelineStage[] = [
        {
          $match: {
            fromRoute: new Types.ObjectId(selectedRouteId),
            createdAt: {
              $gte: startDate,
              $lte: endDate,
            },
          },
        },
        // Lookup related collections
        {
          $lookup: {
            from: 'customers',
            localField: 'sender',
            foreignField: '_id',
            as: 'senderData',
          },
        },
        {
          $lookup: {
            from: 'customers',
            localField: 'receiver',
            foreignField: '_id',
            as: 'receiverData',
          },
        },
        {
          $lookup: {
            from: 'routes',
            localField: 'toRoute',
            foreignField: '_id',
            as: 'toRouteData',
          },
        },
        // Unwind arrays
        { $unwind: '$senderData' },
        { $unwind: '$receiverData' },
        { $unwind: '$toRouteData' },
        // Project required fields
        {
          $project: {
            _id: 1,
            code: 1,
            fullCode: 1,
            subCode: 1,
            name: 1,
            nameProductAndAdditionalInformation: 1,
            quantity: 1,
            createdAt: 1,
            updatedAt: 1,
            sender: {
              name: '$senderName',
              phone: '$senderData.phone',
            },
            receiver: {
              name: '$receiverName',
              phone: '$receiverData.phone',
            },
            toRoute: {
              id: '$toRouteData._id',
              code: '$toRouteData.code',
              name: '$toRouteData.name',
              address: '$toRouteData.address',
            },
            cost: 1,
            homeDelivery: 1,
            homeDeliveryCost: 1,
            carryCost: 1,
            homeDeliveryCostTotal: 1,
            vehicleType: 1,
            itemCost: 1,
            itemValue: 1,
            collectCost: 1,
            collectForCustomer: 1,
            collectForCustomerCost: 1,
            collectForCustomerNote: 1,
            totalCost: 1,
            actualRevenue: 1,
            paymentType: 1,
            upItems: 1,
            downItems: 1,
            smsType: 1,
            timeToSendSMS: 1,
            inventory: 1,
            isReturn: 1,
            notes: 1,
            details: 1,
          },
        },
        // Sort by creation date descending
        {
          $sort: { createdAt: -1 },
        },
      ];

      // Execute aggregation
      const result = await Delivery.aggregate(pipeline);

      // Query money deliveries linked to these deliveries (separate query for performance)
      const deliveryIds = result.map((d: any) => d._id);
      const moneyDeliveryData = await MoneyDelivery.find(
        { deliveryId: { $in: deliveryIds } },
        { deliveryId: 1, dateReturn: 1, contentReturn: 1 }
      ).lean();

      const moneyDeliveryMap = new Map(
        moneyDeliveryData.map(md => [md.deliveryId!.toString(), md])
      );

      // Transform deliveries to ITodayDeliveryItem format
      const deliveryItems: ITodayDeliveryItem[] = result.map((d: any) => {
        const md = moneyDeliveryMap.get(d._id.toString());
        return {
          id: d._id.toString(),
          code: d.code,
          fullCode: d.fullCode,
          subCode: d.subCode,
          name: d.name,
          nameProductAndAdditionalInformation: d.nameProductAndAdditionalInformation,
          quantity: d.quantity,
          sender: d.sender,
          receiver: d.receiver,
          toRoute: {
            id: d.toRoute.id.toString(),
            code: d.toRoute.code,
            name: d.toRoute.name,
            address: d.toRoute.address,
          },
          cost: d.cost,
          homeDelivery: d.homeDelivery,
          homeDeliveryCost: d.homeDeliveryCost,
          itemCost: d.itemCost,
          itemValue: d.itemValue,
          collectCost: d.collectCost,
          collectForCustomer: d.collectForCustomer,
          collectForCustomerCost: d.collectForCustomerCost,
          collectForCustomerNote: d.collectForCustomerNote,
          totalCost: d.totalCost,
          actualRevenue: d.actualRevenue,
          paymentType: d.paymentType,
          upItems: d.upItems || undefined,
          downItems: d.downItems || undefined,
          smsType: d.smsType || undefined,
          timeToSendSMS: d.timeToSendSMS || undefined,
          inventory: d.inventory || undefined,
          isReturn: d.isReturn,
          notes: d.notes,
          details: d.details,
          createdAt: d.createdAt,
          updatedAt: d.updatedAt,
          dateReturn: md?.dateReturn ?? null,
          contentReturn: md?.contentReturn ?? null,
        };
      });

      // Build final response with routeInfo
      const report: ITodayDeliveryReport = {
        deliveries: deliveryItems,
        routeInfo: {
          route: {
            id: fromRoute._id.toString(),
            code: fromRoute.code,
            name: fromRoute.name,
          },
          routeCode: fromRoute.code,
          routeName: fromRoute.name,
        },
      };

      return report;
    } catch (error) {
      Logger.error('Failed to generate cost report', {
        error: error instanceof Error ? error.message : error,
        userId,
        startDate,
        endDate,
      });
      throw error;
    }
  }

  /**
   * Get today's delivery report (no pagination)
   */
  async getTodayReport(userId: string): Promise<ITodayDeliveryReport> {
    try {
      // Get user's selected route information
      const userRouteInfo = await this.userService.getUserSelectedRoute(userId);
      const selectedRouteId = userRouteInfo.selectedRouteId;

      // Get the selected route information
      const fromRoute = await Route.findById(selectedRouteId).lean();
      if (!fromRoute) {
        throw new Error('Selected route not found');
      }

      // Set today's date range (from start of day to end of day)
      const { startOfDay, nextDay } = this.getVietnamTodayRangeUTC();

      // Build aggregation pipeline for today's deliveries
      const pipeline: PipelineStage[] = [
        // Match by fromRoute and today's date, exclude returned deliveries
        {
          $match: {
            fromRoute: new Types.ObjectId(selectedRouteId),
            createdAt: {
              $gte: startOfDay,
              $lt: nextDay,
            },
            isReturn: { $ne: true },
          },
        },
        // Lookup related collections
        {
          $lookup: {
            from: 'customers',
            localField: 'sender',
            foreignField: '_id',
            as: 'senderData',
          },
        },
        {
          $lookup: {
            from: 'customers',
            localField: 'receiver',
            foreignField: '_id',
            as: 'receiverData',
          },
        },
        {
          $lookup: {
            from: 'routes',
            localField: 'toRoute',
            foreignField: '_id',
            as: 'toRouteData',
          },
        },
        // Unwind arrays
        { $unwind: '$senderData' },
        { $unwind: '$receiverData' },
        { $unwind: '$toRouteData' },
        // Project required fields
        {
          $project: {
            _id: 1,
            code: 1,
            fullCode: 1,
            subCode: 1,
            name: 1,
            quantity: 1,
            createdAt: 1,
            updatedAt: 1,
            sender: {
              name: '$senderName',
              phone: '$senderData.phone',
            },
            receiver: {
              name: '$receiverName',
              phone: '$receiverData.phone',
            },
            toRoute: {
              id: '$toRouteData._id',
              code: '$toRouteData.code',
              name: '$toRouteData.name',
              address: '$toRouteData.address',
            },
            cost: 1,
            homeDelivery: 1,
            homeDeliveryCost: 1,
            itemValue: 1,
            itemCost: 1,
            collectCost: 1,
            collectForCustomer: 1,
            collectForCustomerCost: 1,
            collectForCustomerNote: 1,
            totalCost: 1,
            actualRevenue: 1,
            paymentType: 1,
            upItems: 1,
            downItems: 1,
            notes: 1,
            details: 1,
            nameProductAndAdditionalInformation: 1,
          },
        },
        // Sort by creation time (newest first)
        {
          $sort: { createdAt: -1 },
        },
      ];

      // Execute aggregation
      const result = await Delivery.aggregate(pipeline);

      // Transform deliveries to simplified items
      const deliveryItems: ITodayDeliveryItem[] = result.map(
        (d: {
          _id: Types.ObjectId;
          code: string;
          fullCode?: string;
          subCode?: string;
          name: string;
          nameProductAndAdditionalInformation?: string;
          quantity?: number;
          createdAt: Date;
          updatedAt?: Date;
          sender: { name: string; phone: string };
          receiver: { name: string; phone: string };
          toRoute: { id: Types.ObjectId; code: string; name: string; address: string };
          cost: number;
          homeDelivery?: string;
          homeDeliveryCost?: number;
          itemValue: number;
          itemCost: number;
          collectCost?: number;
          collectForCustomer?: number;
          collectForCustomerCost?: number;
          collectForCustomerNote?: string;
          totalCost: number;
          actualRevenue: number;
          paymentType: PaymentType;
          upItems?: string;
          downItems?: string;
          notes?: string;
          details?: {
            weight?: number;
            length?: number;
            width?: number;
            height?: number;
            isOverweight?: boolean;
            convertedWeight?: number;
          };
        }) => ({
          id: d._id.toString(),
          code: d.code,
          fullCode: d.fullCode,
          subCode: d.subCode,
          name: d.name,
          nameProductAndAdditionalInformation: d.nameProductAndAdditionalInformation,
          quantity: d.quantity,
          sender: d.sender,
          receiver: d.receiver,
          toRoute: {
            id: d.toRoute.id.toString(),
            code: d.toRoute.code,
            name: d.toRoute.name,
            address: d.toRoute.address,
          },
          cost: d.cost,
          homeDelivery: d.homeDelivery,
          homeDeliveryCost: d.homeDeliveryCost,
          itemValue: d.itemValue,
          itemCost: d.itemCost,
          collectCost: d.collectCost,
          collectForCustomer: d.collectForCustomer,
          collectForCustomerCost: d.collectForCustomerCost,
          collectForCustomerNote: d.collectForCustomerNote,
          totalCost: d.totalCost,
          actualRevenue: d.actualRevenue,
          paymentType: d.paymentType,
          upItems: d.upItems || undefined,
          downItems: d.downItems || undefined,
          notes: d.notes,
          details: d.details,
          createdAt: d.createdAt,
          updatedAt: d.updatedAt,
        })
      );

      // Build route info
      const routeInfo = {
        route: {
          id: fromRoute._id.toString(),
          code: fromRoute.code,
          name: fromRoute.name,
        },
        routeCode: fromRoute.code,
        routeName: fromRoute.name,
      };

      // Build final response
      const report: ITodayDeliveryReport = {
        deliveries: deliveryItems,
        routeInfo,
      };

      return report;
    } catch (error) {
      Logger.error("Failed to generate today's delivery report", {
        error: error instanceof Error ? error.message : error,
        userId,
      });
      throw error;
    }
  }

  async getListReportReturnDeliveryWithStatusDone(
    userId: string
  ): Promise<IGetListReportReturnDeliveryResponse> {
    try {
      const toRouteId = await this.userService.getUserSelectedRouteId(userId);

      const todayStart = new Date(new Date().setHours(0, 0, 0, 0));
      const todayEnd = new Date(new Date().setHours(23, 59, 59, 999));
      const sevenDaysAgo = new Date(todayStart);
      sevenDaysAgo.setDate(todayStart.getDate() - 7);

      // get quantity of Return created today
      const quantityReturnIsToday = await Delivery.countDocuments({
        toRoute: toRouteId,
        isReturn: true,
        createdAt: {
          $gte: todayStart,
          $lte: todayEnd,
        },
        dateReturn: {
          $gte: todayStart,
          $lte: todayEnd,
        },
      });

      // get quantity of Return created from 7 days ago until start of today
      const quantityReturnIsOld = await Delivery.countDocuments({
        toRoute: toRouteId,
        isReturn: true,
        createdAt: {
          $gte: sevenDaysAgo,
          $lt: todayEnd,
        },
        dateReturn: {
          $gte: todayStart,
          $lte: todayEnd,
        },
      });

      const quantityReturnTotalToday = quantityReturnIsToday + quantityReturnIsOld;

      return {
        quantityReturnIsToday: quantityReturnIsToday,
        quantityReturnIsOld: quantityReturnIsOld,
        quantityReturnTotalToday: quantityReturnTotalToday,
      };
    } catch (error) {
      if (error instanceof Error) {
        throw error;
      }
      throw new Error('Failed to get list money delivery type collect cost with status done');
    }
  }

  async getListReturnDeliveriesByToRouteId(
    userId: string,
    startDate: Date,
    endDate: Date,
    routeId?: string
  ): Promise<IDeliveryResponse[]> {
    try {
      const fromRouteId = await this.userService.getUserSelectedRouteId(userId);

      const where: Record<string, unknown> = {
        fromRoute: fromRouteId,
        createdAt: {
          $gte: startDate,
          $lte: endDate,
        },
      };

      if (routeId) {
        where.toRoute = routeId;
      } else {
        where.toRoute = {
          $ne: fromRouteId,
        };
      }

      const returnDeliveries = await Delivery.find(where)
        .populate([
          {
            path: 'sender',
            select: '_id phone routeId createdAt updatedAt',
            populate: {
              path: 'bankId',
              select: '_id name bankName bankAccount bankBranch bankAddress',
            },
          },
          { path: 'receiver', select: '_id phone routeId createdAt updatedAt' },
          { path: 'fromRoute', select: '_id code name address phone' },
          { path: 'toRoute', select: '_id code name address phone' },
          { path: 'createdByUser', select: '_id username name' },
        ])
        .lean();

      return returnDeliveries.map(delivery =>
        this.transformDeliveryToResponseOptimized(this.toPopulatedDeliveryLean(delivery))
      );
    } catch (error) {
      throw new Error('Failed to get list return deliveries by to route id');
    }
  }

  async getListReturnDeliveriesIsReturnTrueOfToRouteForCalculateCollectForCustomerCost(
    userId: string,
    startDate: Date,
    endDate: Date,
    routeId?: string
  ): Promise<IDeliveryResponse[]> {
    try {
      const toRouteId = await this.userService.getUserSelectedRouteId(userId);

      const where: Record<string, unknown> = {
        toRoute: toRouteId,
        isReturn: true,
        paymentType: PAYMENT_TYPE.DEBT,
        dateReturn: {
          $gte: startDate,
          $lte: endDate,
        },
      };

      if (routeId) {
        where.fromRoute = routeId;
      } else {
        where.fromRoute = {
          $ne: toRouteId,
        };
      }

      const returnDeliveries = await Delivery.find(where)
        .populate([
          {
            path: 'sender',
            select: '_id phone routeId createdAt updatedAt',
            populate: {
              path: 'bankId',
              select: '_id name bankName bankAccount bankBranch bankAddress',
            },
          },
          { path: 'receiver', select: '_id phone routeId createdAt updatedAt' },
          { path: 'fromRoute', select: '_id code name address phone' },
          { path: 'toRoute', select: '_id code name address phone' },
          { path: 'createdByUser', select: '_id username name' },
        ])
        .lean();

      return returnDeliveries.map(delivery =>
        this.transformDeliveryToResponseOptimized(this.toPopulatedDeliveryLean(delivery))
      );
    } catch (error) {
      throw new Error('Failed to get list return deliveries by to route id');
    }
  }

  private isSameVietnamDay(date: Date): boolean {
    const now = new Date();

    const vietnamNow = new Date(now.getTime() + 7 * 60 * 60 * 1000);
    const vietnamDate = new Date(date.getTime() + 7 * 60 * 60 * 1000);

    return (
      vietnamNow.getUTCFullYear() === vietnamDate.getUTCFullYear() &&
      vietnamNow.getUTCMonth() === vietnamDate.getUTCMonth() &&
      vietnamNow.getUTCDate() === vietnamDate.getUTCDate()
    );
  }

  async recoveryDeliveryByFullCode(fullCode: string, note: string, userId: string): Promise<void> {
    try {
      const delivery = await Delivery.findOne({
        fullCode,
        isReturn: true,
      });

      if (!delivery) {
        throw new Error(`Không tìm thấy hàng đã trả với mã ${fullCode}`);
      }

      const selectedRouteId = await this.userService.getUserSelectedRouteId(userId);

      if (delivery.toRoute.toString() !== selectedRouteId.toString()) {
        throw new Error(`Chỉ trạm nhận hàng mới được phép khôi phục mã ${fullCode}`);
      }

      if (!delivery.dateReturn) {
        throw new Error(`Hàng ${fullCode} chưa có ngày trả hàng, không thể khôi phục`);
      }

      if (!this.isSameVietnamDay(new Date(delivery.dateReturn))) {
        throw new Error(
          `Hàng ${fullCode} đã trả qua ngày, không thể khôi phục vì doanh thu ngày trả hàng đã được chốt`
        );
      }

      const moneyDelivery = await MoneyDelivery.findOne({
        deliveryId: delivery._id,
      });

      if (moneyDelivery) {
        if (moneyDelivery.status === MoneyDeliveryStatus.DONE) {
          throw new Error(`Không thể khôi phục hàng ${fullCode} vì phiếu chuyển tiền đã hoàn tất`);
        }

        if (
          moneyDelivery.dateReturn &&
          !this.isSameVietnamDay(new Date(moneyDelivery.dateReturn))
        ) {
          throw new Error(
            `Không thể khôi phục hàng ${fullCode} vì đơn tiền đã trả qua ngày, doanh thu đã được chốt`
          );
        }

        if (moneyDelivery.status !== MoneyDeliveryStatus.WAITING) {
          throw new Error(
            `Không thể khôi phục hàng ${fullCode} vì phiếu chuyển tiền đang ở trạng thái ${moneyDelivery.status}`
          );
        }

        await MoneyDelivery.findByIdAndDelete(moneyDelivery._id);
      }

      const existingNotes = typeof delivery.notes === 'string' ? delivery.notes : '';
      const newNote = existingNotes ? `${note}, ${existingNotes}` : note;

      await Delivery.findByIdAndUpdate(
        delivery._id,
        {
          $set: {
            isReturn: false,
            dateReturn: null,
            notes: newNote,
          },
        },
        { new: true, runValidators: true }
      );
    } catch (error) {
      if (error instanceof Error) {
        throw error;
      }

      throw new Error('Khôi phục hàng thất bại');
    }
  }

  async getListDeliveryInventory(
    userId: string,
    query: IGetListDeliveryInventoryRequest
  ): Promise<IReturnDeliveryResponse[]> {
    try {
      const {
        inventoryType,
        collectCost,
        homeDeliveryCost,
        collectForCustomer,
        paymentType,
        itemValue,
        time,
      } = query;

      const routeId = await this.userService.getUserSelectedRouteId(userId);
      const where: Record<string, unknown> = {
        isReturn: false,
      };

      if (inventoryType === InventoryType.TO_ROUTE) {
        where.toRoute = routeId;
      } else if (inventoryType === InventoryType.FROM_ROUTE) {
        where.fromRoute = routeId;
      }

      if (collectCost === true) {
        where.collectCost = { $gt: 0 };
      }

      if (homeDeliveryCost === true) {
        where.homeDeliveryCost = { $gt: 0 };
      }

      if (collectForCustomer === true) {
        where.collectForCustomer = { $gt: 0 };
      }

      if (paymentType === true) {
        where.paymentType = PAYMENT_TYPE.DEBT;
      }

      if (itemValue === true) {
        where.itemValue = { $gt: 0 };
      }

      const daysToSubtract = time || 15;
      const today = new Date();
      today.setHours(0, 0, 0, 0);
      const cutoffDate = new Date(today);
      cutoffDate.setDate(cutoffDate.getDate() - daysToSubtract);
      cutoffDate.setHours(23, 59, 59, 999);
      where.createdAt = { $lte: cutoffDate };

      // Query deliveries
      const deliveries = await Delivery.find(where)
        .populate([
          { path: 'sender', select: '_id name phone routeId createdAt updatedAt' },
          { path: 'receiver', select: '_id name phone routeId createdAt updatedAt' },
          { path: 'fromRoute', select: '_id code name address createdAt updatedAt' },
          { path: 'toRoute', select: '_id code name address createdAt updatedAt' },
          { path: 'fromRoute', select: '_id code name address createdAt updatedAt' },
          { path: 'createdByUser', select: '_id username name' },
        ])
        .sort({ createdAt: 1 })
        .lean();

      const populatedDeliveries = this.toPopulatedReturnDeliveryLean(deliveries);

      const deliveriesResponse: IReturnDeliveryResponse[] = populatedDeliveries.map(
        (item: any) => ({
          id: item._id.toString(),
          code: item.code,
          name: item.name,
          fullCode: item.fullCode,
          subCode: item.subCode,
          quantity: item.quantity,
          sender: {
            name: item.senderName,
            phone: item.sender.phone,
          },
          receiver: {
            name: item.receiverName,
            phone: item.receiver.phone,
          },
          fromRoute: {
            id: item.fromRoute._id.toString(),
            code: item.fromRoute.code,
            name: item.fromRoute.name,
          },
          toRoute: {
            id: item.toRoute._id.toString(),
            code: item.toRoute.code,
            name: item.toRoute.name,
          },
          cost: item.cost,
          homeDelivery: item.homeDelivery,
          homeDeliveryCost: item.homeDeliveryCost,
          collectForCustomer: item.collectForCustomer,
          collectForCustomerCost: item.collectForCustomerCost,
          collectForCustomerNote: item.collectForCustomerNote,
          itemValue: item.itemValue,
          itemCost: item.itemCost,
          totalCost: item.totalCost,
          actualRevenue: item.actualRevenue,
          paymentType: item.paymentType,
          notes: item.notes,
          isReturn: item.isReturn,
          createdAt: item.createdAt,
          updatedAt: item.updatedAt,
          upItems: item.upItems || '',
          downItems: item.downItems || '',
          inventory: item.inventory || '',
          smsType: item.smsType,
          smsStatus: item.smsStatus,
          timeToSendSMS: item.timeToSendSMS,
          quantityReturn: item.quantityReturn || 0,
          dateReturn: item.dateReturn,
          collectCost: item.collectCost || 0,
          createdByUser: {
            _id: item.createdByUser._id.toString(),
            username: item.createdByUser.username,
            name: item.createdByUser.name,
          },
          nameProductAndAdditionalInformation: item.nameProductAndAdditionalInformation || '',
        })
      );

      return deliveriesResponse;
    } catch (error) {
      if (error instanceof Error) {
        throw error;
      }
      throw new Error('Failed to get list delivery inventory');
    }
  }

  async getListDeliveryInventoryAboutHomeDelivery(
    userId: string
  ): Promise<IGetListDeliveryInventoryAboutHomeDeliveryResponse> {
    try {
      const routeId = await this.userService.getUserSelectedRouteId(userId);

      const deliveries = await Delivery.find({
        isReturn: false,
        toRoute: routeId,
        homeDeliveryCost: { $gt: 0 },
      })
        .populate([
          { path: 'sender', select: '_id name phone routeId createdAt updatedAt' },
          { path: 'receiver', select: '_id name phone routeId createdAt updatedAt' },
          { path: 'fromRoute', select: '_id code name address createdAt updatedAt' },
          { path: 'toRoute', select: '_id code name address createdAt updatedAt' },
          { path: 'fromRoute', select: '_id code name address createdAt updatedAt' },
          { path: 'createdByUser', select: '_id username name' },
        ])
        .sort({ createdAt: 1 })
        .lean();

      const populatedDeliveries = this.toPopulatedReturnDeliveryLean(deliveries);

      const deliveriesResponse: IReturnDeliveryResponse[] = populatedDeliveries.map(
        (item: any) => ({
          id: item._id.toString(),
          code: item.code,
          name: item.name,
          fullCode: item.fullCode,
          subCode: item.subCode,
          quantity: item.quantity,
          sender: {
            name: item.senderName,
            phone: item.sender.phone,
          },
          receiver: {
            name: item.receiverName,
            phone: item.receiver.phone,
          },
          toRoute: {
            id: item.toRoute._id.toString(),
            code: item.toRoute.code,
            name: item.toRoute.name,
          },
          fromRoute: {
            id: item.fromRoute._id.toString(),
            code: item.fromRoute.code,
            name: item.fromRoute.name,
          },
          cost: item.cost,
          homeDelivery: item.homeDelivery,
          homeDeliveryCost: item.homeDeliveryCost,
          collectForCustomer: item.collectForCustomer,
          collectForCustomerCost: item.collectForCustomerCost,
          collectForCustomerNote: item.collectForCustomerNote,
          itemValue: item.itemValue,
          itemCost: item.itemCost,
          totalCost: item.totalCost,
          actualRevenue: item.actualRevenue,
          paymentType: item.paymentType,
          notes: item.notes,
          isReturn: item.isReturn,
          createdAt: item.createdAt,
          updatedAt: item.updatedAt,
          upItems: item.upItems || '',
          downItems: item.downItems || '',
          inventory: item.inventory || '',
          smsType: item.smsType,
          smsStatus: item.smsStatus,
          timeToSendSMS: item.timeToSendSMS,
          quantityReturn: item.quantityReturn || 0,
          dateReturn: item.dateReturn,
          collectCost: item.collectCost || 0,
          createdByUser: {
            _id: item.createdByUser._id.toString(),
            username: item.createdByUser.username,
            name: item.createdByUser.name,
          },
          nameProductAndAdditionalInformation: item.nameProductAndAdditionalInformation || '',
        })
      );

      let totalAllCostWithPaymentTypePaid = 0;
      let totalCostWithPaymentTypePaid = 0; // cước phí (đã thu)
      let totalItemCostWithPaymentTypePaid = 0; // phí giá trị (đã thu)
      let totalCollectForCustomerCostWithPaymentTypePaid = 0; // phụ phí đi (đã thu)

      let totalAllCostWithPaymentTypeDebt = 0;
      let totalCostWithPaymentTypeDebt = 0; // cước phí (nợ)
      let totalItemCostWithPaymentTypeDebt = 0; // phí giá trị (nợ)
      let totalCollectForCustomerCostWithPaymentTypeDebt = 0; // phụ phí đi (nợ)

      let totalHomeDeliveryCostWithPaymentTypePaid = 0;
      let totalHomeDeliveryCostWithPaymentTypeDebt = 0;

      let totalCost = 0;
      let totalHomeDeliveryCost = 0;
      let totalCollectForCustomer = 0;
      let totalCollectCost = 0;
      let totalActualCost = 0;

      deliveriesResponse.forEach(delivery => {
        const isPaid = delivery.paymentType === PAYMENT_TYPE.PAID;
        const isDebt = delivery.paymentType === PAYMENT_TYPE.DEBT;

        totalCollectForCustomer += delivery.collectForCustomer || 0;
        totalCollectCost += delivery.collectCost || 0;

        if (isPaid) {
          totalCostWithPaymentTypePaid += delivery.cost;
          totalItemCostWithPaymentTypePaid += delivery.itemCost;
          totalCollectForCustomerCostWithPaymentTypePaid += delivery.collectForCustomerCost || 0;

          // GTN đã thu
          totalHomeDeliveryCostWithPaymentTypePaid += delivery.homeDeliveryCost || 0;
        }

        if (isDebt) {
          totalCostWithPaymentTypeDebt += delivery.cost;
          totalItemCostWithPaymentTypeDebt += delivery.itemCost;
          totalCollectForCustomerCostWithPaymentTypeDebt += delivery.collectForCustomerCost || 0;

          //GTN nợ
          totalHomeDeliveryCostWithPaymentTypeDebt += delivery.homeDeliveryCost || 0;
        }
      });

      totalAllCostWithPaymentTypePaid =
        totalCostWithPaymentTypePaid +
        totalItemCostWithPaymentTypePaid +
        totalCollectForCustomerCostWithPaymentTypePaid;

      totalAllCostWithPaymentTypeDebt =
        totalCostWithPaymentTypeDebt +
        totalItemCostWithPaymentTypeDebt +
        totalCollectForCustomerCostWithPaymentTypeDebt;

      totalCost = totalAllCostWithPaymentTypePaid + totalAllCostWithPaymentTypeDebt;

      totalHomeDeliveryCost =
        totalHomeDeliveryCostWithPaymentTypePaid + totalHomeDeliveryCostWithPaymentTypeDebt;

      totalActualCost =
        totalAllCostWithPaymentTypeDebt +
        totalHomeDeliveryCostWithPaymentTypeDebt +
        totalCollectCost +
        totalCollectForCustomer;

      const sum = {
        totalAllCostWithPaymentTypePaid,
        totalHomeDeliveryCostWithPaymentTypePaid,
        totalAllCostWithPaymentTypeDebt,
        totalHomeDeliveryCostWithPaymentTypeDebt,
        totalCost,
        totalHomeDeliveryCost,
        totalCollectForCustomer,
        totalCollectCost,
        totalActualCost,
      };

      return {
        data: deliveriesResponse,
        sum,
      };
    } catch (error) {
      if (error instanceof Error) {
        throw error;
      }
      throw new Error('Failed to get list delivery inventory about home delivery');
    }
  }
}
