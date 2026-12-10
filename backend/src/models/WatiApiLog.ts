import mongoose, { Schema, Document } from 'mongoose';

export interface IWatiApiLog extends Document {
  operation: string;
  method: string;
  endpoint: string;
  statusCode: number;
  ok: boolean;
  durationMs: number;
  errorMessage?: string;
  createdAt: Date;
}

const WatiApiLogSchema = new Schema<IWatiApiLog>(
  {
    operation: { type: String, required: true, index: true },
    method: { type: String, required: true },
    endpoint: { type: String, required: true },
    statusCode: { type: Number, required: true, index: true },
    ok: { type: Boolean, required: true, index: true },
    durationMs: { type: Number, default: 0 },
    errorMessage: { type: String },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

WatiApiLogSchema.index({ createdAt: -1 });

export const WatiApiLogModel = mongoose.model<IWatiApiLog>('WatiApiLog', WatiApiLogSchema);

