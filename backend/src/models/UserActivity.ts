import mongoose, { Schema, Document } from 'mongoose';

export interface IUserActivity extends Document {
  userId: string;
  userName: string;
  userRole?: string;
  page: string;
  actionType: string;
  summary: string;
  durationSeconds?: number;
  metadata?: Record<string, unknown>;
  createdAt: Date;
}

const UserActivitySchema = new Schema<IUserActivity>(
  {
    userId: { type: String, required: true, index: true },
    userName: { type: String, required: true },
    userRole: { type: String, index: true },
    page: { type: String, required: true },
    actionType: { type: String, required: true, index: true },
    summary: { type: String, required: true },
    durationSeconds: { type: Number },
    metadata: { type: Schema.Types.Mixed },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

UserActivitySchema.index({ userId: 1, createdAt: -1 });

export const UserActivityModel = mongoose.model<IUserActivity>('UserActivity', UserActivitySchema);

