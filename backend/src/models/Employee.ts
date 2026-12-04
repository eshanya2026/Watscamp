import mongoose, { Schema, Document } from 'mongoose';

export type ConsentStatus = 'Opted-In' | 'Opted-Out' | 'Pending Verification' | 'Unknown';

export interface IEmployee extends Document {
  selectionNumber: number;
  employeeId: string;
  name: string;
  category: string;
  staffType: string;
  department: string;
  designation: string;
  whatsappNumber: string;
  normalizedPhone: string;
  maskedNumber: string;
  isValidNumber: boolean;
  consentStatus: ConsentStatus;
  consentSource?: string;
  active: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const EmployeeSchema = new Schema<IEmployee>(
  {
    selectionNumber: { type: Number, required: true, unique: true, index: true },
    employeeId: { type: String, required: true, unique: true, uppercase: true, trim: true },
    name: { type: String, required: true, trim: true, index: true },
    category: { type: String, default: 'Medical / Clinical' },
    staffType: { type: String, default: 'Non-Teaching' },
    department: { type: String, required: true, trim: true, index: true },
    designation: { type: String, required: true, trim: true, index: true },
    whatsappNumber: { type: String, required: true, trim: true },
    normalizedPhone: { type: String, default: '', index: true },
    maskedNumber: { type: String, required: true },
    isValidNumber: { type: Boolean, default: true, index: true },
    consentStatus: {
      type: String,
      enum: ['Opted-In', 'Opted-Out', 'Pending Verification', 'Unknown'],
      default: 'Opted-In',
      index: true,
    },
    consentSource: { type: String, default: 'HR Master' },
    active: { type: Boolean, default: true, index: true },
  },
  { timestamps: true }
);

EmployeeSchema.index({ department: 1, designation: 1, selectionNumber: 1 });

export const EmployeeModel = mongoose.model<IEmployee>('Employee', EmployeeSchema);

