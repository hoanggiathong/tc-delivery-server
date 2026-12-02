import { DeliveryController } from '@/controllers/delivery.controller';
import { authenticateToken } from '@/middlewares/auth.middleware';
import { validate } from '@/middlewares/validation.middleware';
import {
  createDeliverySchema,
  deleteDeliveryByFullCodeSchema,
  deliveryCodeSchema,
  deliveryCostReportSchema,
  deliveryFullCodeSchema,
  deliveryParamsSchema,
  frequentCustomersSchema,
  getListDeliveryInventorySchema,
  getNextCodeSchema,
  recoveryDeliveryByFullCodeSchema,
  updateDeliverySchema,
} from '@/schemas/delivery.schema';
import { z } from 'zod';
import { PHONE_NUMBER_PATTERN, VALIDATION_MESSAGES } from '@/utils/validation-patterns';
import { requireRole, ROLES } from '@/middlewares/role.middleware';
import { Router } from 'express';

const router = Router();
const deliveryController = new DeliveryController();

/**
 * @swagger
 * components:
 *   schemas:
 *     Delivery:
 *       type: object
 *       required:
 *         - code
 *         - sender
 *         - receiver
 *         - fromRoute
 *         - toRoute
 *         - name
 *         - cost
 *         - createdByUser
 *       properties:
 *         id:
 *           type: string
 *           description: The auto-generated id of the delivery
 *         code:
 *           type: string
 *           description: The unique code of the delivery
 *         sender:
 *           $ref: '#/components/schemas/Customer'
 *         receiver:
 *           $ref: '#/components/schemas/Customer'
 *         fromRoute:
 *           $ref: '#/components/schemas/Route'
 *         toRoute:
 *           $ref: '#/components/schemas/Route'
 *         name:
 *           type: string
 *           description: Name of the delivery item
 *         cost:
 *           type: number
 *           description: The cost for delivery
 *         homeDelivery:
 *           type: string
 *           description: Home delivery option
 *         homeDeliveryCost:
 *           type: number
 *           description: Cost for home delivery
 *         itemValue:
 *           type: number
 *           description: Value of the item
 *         itemCost:
 *           type: number
 *           description: Cost for item handling
 *         collectCost:
 *           type: number
 *           description: Cost for collection
 *         collectForCustomer:
 *           type: boolean
 *           description: Whether to collect for customer
 *         collectForCustomerCost:
 *           type: number
 *           description: Cost for collecting for customer
 *         collectForCustomerNote:
 *           type: string
 *           description: Note for customer collection
 *         createdByUser:
 *           type: string
 *           description: The username of the user who created the delivery
 *         createdAt:
 *           type: string
 *           format: date-time
 *         updatedAt:
 *           type: string
 *           format: date-time
 *     CreateDeliveryRequest:
 *       type: object
 *       required:
 *         - senderName
 *         - senderPhone
 *         - receiverName
 *         - receiverPhone
 *         - fromRouteId
 *         - toRouteId
 *         - name
 *         - cost
 *         - homeDelivery
 *         - homeDeliveryCost
 *         - itemValue
 *         - itemCost
 *         - collectCost
 *         - collectForCustomer
 *         - collectForCustomerCost
 *         - collectForCustomerNote
 *       properties:
 *         senderName:
 *           type: string
 *           description: Name of the sender
 *         senderPhone:
 *           type: string
 *           description: Phone number of the sender
 *         receiverName:
 *           type: string
 *           description: Name of the receiver
 *         receiverPhone:
 *           type: string
 *           description: Phone number of the receiver
 *         fromRouteId:
 *           type: string
 *           description: ID of the source route
 *         toRouteId:
 *           type: string
 *           description: ID of the destination route
 *         name:
 *           type: string
 *           description: Name of the delivery item
 *         cost:
 *           type: number
 *           description: The cost for delivery
 *         homeDelivery:
 *           type: string
 *           description: Home delivery option
 *         homeDeliveryCost:
 *           type: number
 *           description: Cost for home delivery
 *         itemValue:
 *           type: number
 *           description: Value of the item
 *         itemCost:
 *           type: number
 *           description: Cost for item handling
 *         collectCost:
 *           type: number
 *           description: Cost for collection
 *         collectForCustomer:
 *           type: boolean
 *           description: Whether to collect for customer
 *         collectForCustomerCost:
 *           type: number
 *           description: Cost for collecting for customer
 *         collectForCustomerNote:
 *           type: string
 *           description: Note for customer collection
 *     UpdateDeliveryRequest:
 *       type: object
 *       properties:
 *         senderName:
 *           type: string
 *           description: Name of the sender
 *         senderPhone:
 *           type: string
 *           description: Phone number of the sender
 *         receiverName:
 *           type: string
 *           description: Name of the receiver
 *         receiverPhone:
 *           type: string
 *           description: Phone number of the receiver
 *         fromRouteId:
 *           type: string
 *           description: ID of the source route
 *         toRouteId:
 *           type: string
 *           description: ID of the destination route
 *         name:
 *           type: string
 *           description: Name of the delivery item
 *         cost:
 *           type: number
 *           description: The cost for delivery
 *         homeDelivery:
 *           type: string
 *           description: Home delivery option
 *         homeDeliveryCost:
 *           type: number
 *           description: Cost for home delivery
 *         itemValue:
 *           type: number
 *           description: Value of the item
 *         itemCost:
 *           type: number
 *           description: Cost for item handling
 *         collectCost:
 *           type: number
 *           description: Cost for collection
 *         collectForCustomer:
 *           type: boolean
 *           description: Whether to collect for customer
 *         collectForCustomerCost:
 *           type: number
 *           description: Cost for collecting for customer
 *         collectForCustomerNote:
 *           type: string
 *           description: Note for customer collection
 */

router.use(authenticateToken);

router.post('/', validate(createDeliverySchema), deliveryController.createDelivery);
router.get('/', deliveryController.getAllDeliveries);

// Specific routes must come before parameterized routes
router.get('/next-code', validate(getNextCodeSchema), deliveryController.getNextCode);
router.get('/cost-report', validate(deliveryCostReportSchema), deliveryController.getCostReport);
router.get('/today-report', deliveryController.getTodayReport);

router.get(
  '/inventory/home-delivery',
  deliveryController.getListDeliveryInventoryAboutHomeDelivery
);
router.get(
  '/inventory',
  validate(getListDeliveryInventorySchema),
  deliveryController.getListDeliveryInventory
);

router.get(
  '/search/:fullCode',
  validate(deliveryFullCodeSchema),
  deliveryController.getDeliveryByFullCodeFromUserRoute
);

router.get(
  '/transfer/search/:fullCode',
  validate(deliveryFullCodeSchema),
  deliveryController.getDeliveryByFullCodeForTransfer
);

// Parameterized routes should come after specific routes
router.get('/:id', validate(deliveryParamsSchema), deliveryController.getDeliveryById);

router.get(
  '/code/:deliveryIdentifier',
  validate(deliveryCodeSchema),
  deliveryController.getDeliveryByCode
);

router.get('/related/:senderName', deliveryController.getRelatedDeliveriesBySender);

router.get(
  '/frequent-customers/:senderIdentifier',
  validate(frequentCustomersSchema),
  deliveryController.getFrequentCustomers
);

// A null replacement removes only the suggestion at the user's selected station.
const phone = z.string().min(1).regex(PHONE_NUMBER_PATTERN, VALIDATION_MESSAGES.PHONE_NUMBER).trim();
router.patch('/frequent-customers/:senderIdentifier/:key',
  requireRole(ROLES.ALL),
  validate(z.object({
    params: z.object({ senderIdentifier: z.string().min(1).max(100), key: z.string().regex(/^[a-f0-9]{64}$/) }),
    body: z.object({
      revision: z.string().regex(/^(history|[a-f0-9]{64})$/),
      replacement: z.object({
        senderName: z.string().trim().min(1).max(200),
        receiverName: z.string().trim().min(1).max(200),
        senderPhone: phone, receiverPhone: phone,
        toRouteId: z.string().regex(/^[a-f0-9]{24}$/),
      }).nullable(),
    }),
  })),
  deliveryController.changeSuggestion
);

// Recovery delivery by fullCode - must come before /:id route
router.put(
  '/recovery',
  validate(recoveryDeliveryByFullCodeSchema),
  deliveryController.recoveryDeliveryByFullCode
);

router.put(
  '/:id',
  validate(deliveryParamsSchema),
  validate(updateDeliverySchema),
  deliveryController.updateDelivery
);

// Delete delivery by fullCode with password verification
router.delete(
  '/by-fullcode/:fullCode',
  validate(deleteDeliveryByFullCodeSchema),
  deliveryController.deleteDeliveryByFullCode
);

router.delete('/:id', validate(deliveryParamsSchema), deliveryController.deleteDelivery);

export default router;
