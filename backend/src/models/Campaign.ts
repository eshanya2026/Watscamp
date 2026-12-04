import mongoose, { Schema, Document } from 'mongoose';

export interface ICampaign extends Document {
  campaignId: string;
  title: string;
  deletedAt?: Date;
  latestDraftId?: string;
  latestRunId?: string;
  latestMessageVersionId?: string;
  createdBy: {
    userId: string;
    name: string;
    email: string;
  };
  createdAt: Date;
  updatedAt: Date;
}

const CampaignSchema = new Schema<ICampaign>(
  {
    campaignId: { type: String, required: true, unique: true, index: true },
    title: { type: String, required: true, trim: true },
    deletedAt: { type: Date },
    latestDraftId: { type: String, index: true },
    latestRunId: { type: String, index: true },
    latestMessageVersionId: { type: String },
    createdBy: {
      userId: { type: String, required: true },
      name: { type: String, required: true },
      email: { type: String, required: true },
    },
  },
  { timestamps: true }
);

export const CampaignModel = mongoose.model<ICampaign>('Campaign', CampaignSchema);

