import { Schema, model } from 'mongoose';

// One document atomically retires the old suggestion and publishes its replacement.
const changeSchema = new Schema({
  _id: { type: String, required: true },
  station: { type: String, required: true },
  oldPhone: { type: String, required: true },
  oldKey: { type: String, required: true },
  changedAt: { type: Date, required: true },
  replacement: {
    type: new Schema({
      senderPhone: { type: String, required: true },
      senderName: { type: String, required: true },
      receiverPhone: { type: String, required: true },
      receiverName: { type: String, required: true },
      toRouteId: { type: String, required: true },
    }, { _id: false }),
    default: null,
  },
});
changeSchema.index({ station: 1, oldPhone: 1 });
changeSchema.index({ station: 1, 'replacement.senderPhone': 1 });
export const FrequentCustomerChange = model('FrequentCustomerChange', changeSchema);
