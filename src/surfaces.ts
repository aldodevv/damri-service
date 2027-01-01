import type { FactoryProvider, Type } from '@nestjs/common'
import { DemoPayment, PAYMENT } from './connectors/payment.js'
import {
  AuthService,
  CustomerAccountController,
  PublicAuthController,
  StaffAuthController,
} from './modules/auth.js'
import { BookingController, BookingService, WebhookController } from './modules/booking.js'
import { CatalogController, CatalogService } from './modules/catalog.js'
import { ContentController } from './modules/content.js'
import { StaffControlController } from './modules/staff-control.js'
import { StaffFleetController } from './modules/staff-fleet.js'
import { StaffFleetActionController } from './modules/staff-fleet-actions.js'
import { StaffPricingController } from './modules/staff-pricing.js'
import { StaffPromoController } from './modules/staff-promo.js'
import { StaffCounterController } from './modules/staff-counter.js'
import { StaffRefundController } from './modules/staff-refund.js'
import { StaffService, StaffUserController } from './modules/staff-users.js'
import { StaffDriverController } from './modules/staff-drivers.js'
import { StaffSettingController } from './modules/staff-settings.js'
import { StaffReportController } from './modules/staff-reports.js'
import { PublicCareController, StaffCareController } from './modules/care.js'
import { PublicCharterController, StaffCharterController } from './modules/charter.js'
import { CustomerTicketController, SupportController } from './modules/support.js'
import { FieldController } from './modules/field.js'
import { FieldMapController, PublicMapController } from './modules/map.js'
import { FieldCrewController, StaffCrewController } from './modules/crew.js'
import { FieldExpenseController, StaffExpenseController } from './modules/expenses.js'
import { FieldTripAuditController, StaffTripAuditController } from './modules/trip-audits.js'
import { StaffOpsController } from './modules/staff-ops.js'
import { StaffTripsController } from './modules/staff-trips.js'
import { AccountController } from './modules/account.js'
import { InsightController } from './modules/insight.js'
import {
  CustomerCharterController,
  CustomerComplaintController,
  FieldComplaintController,
} from './modules/my-requests.js'
import { CustomerChatController, StaffChatController } from './modules/chat.js'
import { StaffServicesController } from './modules/staff-services.js'
import { CustomerPromoController, TripGuideController } from './modules/trip-guide.js'
import { PublicCounterController, StaffCounterInfoController } from './modules/counters.js'
import { StaffInboxController } from './modules/staff-inbox.js'
import { StaffNetworkController, StaffVehicleController } from './modules/staff-network.js'
import { WaitlistController } from './modules/waitlist.js'
import type { Topic } from './platform/socket.js'
import { createSurface, type Deps } from './platform/app.js'
import type { Config } from './platform/config.js'
import { CONFIG } from './platform/pipeline.js'

export const CONTROLLERS = {
  PUBLIC: [
    CatalogController,
    TripGuideController,
    CustomerPromoController,
    PublicCounterController,
    CustomerChatController,
    PublicAuthController,
    CustomerAccountController,
    BookingController,
    WebhookController,
    ContentController,
    AccountController,
    WaitlistController,
    CustomerComplaintController,
    CustomerCharterController,
    InsightController,
    SupportController,
    CustomerTicketController,
    PublicCareController,
    PublicCharterController,
    PublicMapController,
  ],
  STAFF: [
    StaffAuthController,
    StaffChatController,
    StaffServicesController,
    StaffCounterInfoController,
    StaffInboxController,
    StaffNetworkController,
    StaffVehicleController,
    FieldComplaintController,
    StaffOpsController,
    StaffControlController,
    StaffFleetActionController,
    StaffFleetController,
    StaffPricingController,
    StaffPromoController,
    StaffCounterController,
    StaffRefundController,
    StaffUserController,
    StaffDriverController,
    StaffTripsController,
    StaffSettingController,
    StaffReportController,
    StaffCareController,
    StaffCharterController,
    StaffCrewController,
    StaffExpenseController,
    StaffTripAuditController,
    FieldController,
    FieldCrewController,
    FieldExpenseController,
    FieldTripAuditController,
    FieldMapController,
  ],
} satisfies Record<string, Type[]>
const payment: FactoryProvider = {
  provide: PAYMENT,
  useFactory: (c: Config) => new DemoPayment(c.PAYMENT_WEBHOOK_SECRET),
  inject: [CONFIG],
}
const providers = [
  AuthService,
  CatalogService,
  BookingService,
  StaffService,
  payment as unknown as Type,
]

const ID = '([0-9a-f-]{36})'
const byId = (m: RegExpExecArray) => ({ params: { id: m[1] } })

// topik WebSocket dan endpoint yang dipakainya
export const TOPICS: Record<'PUBLIC' | 'STAFF', Topic[]> = {
  PUBLIC: [
    { match: /^buses$/, controller: PublicMapController, method: 'buses', seconds: 2 },
    {
      match: new RegExp(`^bus:${ID}$`),
      controller: PublicMapController,
      method: 'bus',
      seconds: 2,
      input: byId,
    },
    {
      match: new RegExp(`^seats:${ID}:(\\d{1,3}):(\\d{1,3})$`),
      controller: CatalogController,
      method: 'seats',
      seconds: 15,
      input: (m) => ({ params: { id: m[1] }, query: { fromSeq: m[2], toSeq: m[3] } }),
    },
    {
      match: new RegExp(`^ticket:${ID}$`),
      controller: CustomerTicketController,
      method: 'live',
      seconds: 2,
      input: byId,
    },
    { match: /^chat$/, controller: CustomerChatController, method: 'get', seconds: 30 },
    {
      match: /^notifications$/,
      controller: AccountController,
      method: 'notifications',
      seconds: 30,
    },
  ],
  STAFF: [
    {
      match: /^fleet(?:\?([\w=&-]{1,160}))?$/,
      controller: StaffControlController,
      method: 'snapshot',
      seconds: 10,
      input: (m) => ({ query: Object.fromEntries(new URLSearchParams(m[1] ?? '')) }),
    },
    { match: /^positions$/, controller: StaffControlController, method: 'positions', seconds: 2 },
    {
      match: new RegExp(`^duty:${ID}$`),
      controller: FieldMapController,
      method: 'map',
      seconds: 2,
      input: byId,
    },
    { match: /^chats$/, controller: StaffChatController, method: 'list', seconds: 30 },
    {
      match: new RegExp(`^chat:${ID}$`),
      controller: StaffChatController,
      method: 'get',
      seconds: 30,
      input: byId,
    },
    { match: /^notifications$/, controller: StaffInboxController, method: 'list', seconds: 30 },
  ],
}

export const publicApp = (d: Deps) =>
  createSurface('PUBLIC', CONTROLLERS.PUBLIC, providers, d, TOPICS.PUBLIC)
export const staffApp = (d: Deps) =>
  createSurface('STAFF', CONTROLLERS.STAFF, providers, d, TOPICS.STAFF)
