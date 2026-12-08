import type { ProviderSiteAvailability } from "../../providers/domain/provider-night-availability";
import type { FeedbackSummaryDto } from "../dto/feedback-summary.dto";
import type { PublicRoomCalendarDto } from "../dto/public-room-calendar.dto";
import type { ReservationWithRoomName } from "../dto/reservation-with-room.dto";
import type {
  PublicRoomProviderNights,
  PublicSiteProviderNights,
} from "../services/reservation-occupancy.service";
import type { SiteOccupancy } from "../utils/reservation-occupancy.util";

import {
  Body,
  Controller,
  Get,
  Param,
  ParseIntPipe,
  Post,
  Query,
  UseGuards,
} from "@nestjs/common";

import { DateRangeQueryDto } from "../../shared/dto/date-range-query.dto";
import { InternalApiKeyGuard } from "../../shared/guards/internal-api-key.guard";
import { CancelReservationDto } from "../dto/cancel-reservation.dto";
import { CheckoutReservationDto } from "../dto/checkout-reservation.dto";
import { CreateReservationDto } from "../dto/create-reservation.dto";
import { ExceptionalRefundRequestDto } from "../dto/exceptional-refund-request.dto";
import { FinalizeReservationDto } from "../dto/finalize-reservation.dto";
import { ReportHostCannotHostDto } from "../dto/host-cannot-host.dto";
import { ReportNoShowDto } from "../dto/no-show.dto";
import { ProviderRoomPricesDto } from "../dto/provider-room-prices.dto";
import { QuoteReservationDto } from "../dto/quote-reservation.dto";
import { ReservationPublicSummaryDto } from "../dto/reservation-public-summary.dto";
import { SubmitFeedbackDto } from "../dto/submit-feedback.dto";
import { TravelerCancelReservationDto } from "../dto/traveler-cancel-reservation.dto";
import {
  ReservationService,
  toPublicQuote,
} from "../services/reservation.service";
import { ReservationFeedbackService } from "../services/reservation-feedback.service";
import { ReservationHistoryService } from "../services/reservation-history.service";
import { ReservationHostCannotHostService } from "../services/reservation-host-cannot-host.service";
import { ReservationLifecycleService } from "../services/reservation-lifecycle.service";
import { ReservationNoShowService } from "../services/reservation-no-show.service";
import { ReservationOccupancyService } from "../services/reservation-occupancy.service";
import { ReservationRefundService } from "../services/reservation-refund.service";

/**
 * Route classification (F0):
 * PUBLIC (traveler, browser): feedback/:token (GET/POST), quote, checkout,
 *   public/rooms/:room_id/calendar, GET :id (requires ?session_id).
 * INTERNAL (X-Internal-Key, via web/php/booking_host_api.php): everything else.
 * PATCH /:id (confirm without payment) and DELETE /:id were removed.
 */
@Controller({
  path: "reservations",
  version: "1",
})
export class ReservationController {
  constructor(
    private readonly reservationService: ReservationService,
    private readonly lifecycleService: ReservationLifecycleService,
    private readonly refundService: ReservationRefundService,
    private readonly feedbackService: ReservationFeedbackService,
    private readonly noShowService: ReservationNoShowService,
    private readonly hostCannotHostService: ReservationHostCannotHostService,
    private readonly historyService: ReservationHistoryService,
    private readonly occupancyService: ReservationOccupancyService,
  ) {}

  @Get("by-site/:site_id/range")
  @UseGuards(InternalApiKeyGuard)
  async findBySiteRange(
    @Param("site_id", ParseIntPipe) site_id: number,
    @Query() range: DateRangeQueryDto,
  ): Promise<ReservationWithRoomName[]> {
    const rows = await this.reservationService.find_active_by_site_and_range(
      site_id,
      range.from,
      range.to,
    );
    // eslint-disable-next-line @typescript-eslint/no-unsafe-return -- TypeORM query builder
    return rows;
  }

  /**
   * Read-only occupancy calendar of the host panel (Reservas tab): per room,
   * night ranges reserved / blocked / external (iCal) / unavailable. `from`
   * and `to` are inclusive nights (YYYY-MM-DD), max 62. Provider sites get
   * only their v4p reservations (no blocks / availability).
   */
  @Get("by-site/:site_id/occupancy")
  @UseGuards(InternalApiKeyGuard)
  getSiteOccupancy(
    @Param("site_id", ParseIntPipe) site_id: number,
    @Query("from") from: string,
    @Query("to") to: string,
  ): Promise<SiteOccupancy> {
    return this.occupancyService.getSiteOccupancy(site_id, from, to);
  }

  /**
   * Weekly live provider availability of the host calendar (provider sites):
   * per room and night available / no_offer / unknown. `from`/`to` are
   * inclusive nights, max 7. "no_offer" is not "occupied".
   */
  @Get("by-site/:site_id/provider-availability")
  @UseGuards(InternalApiKeyGuard)
  getSiteProviderAvailability(
    @Param("site_id", ParseIntPipe) site_id: number,
    @Query("from") from: string,
    @Query("to") to: string,
  ): Promise<ProviderSiteAvailability> {
    return this.occupancyService.getProviderAvailability(site_id, from, to);
  }

  /**
   * /reservar date picker hint of a provider room: 7 nights from `from`.
   * Internal (php/booking_reservation_api.php, session rate limit): each call
   * may run up to 7 provider searches, so the browser never calls it directly.
   */
  @Get("by-room/:room_id/provider-nights")
  @UseGuards(InternalApiKeyGuard)
  getPublicRoomProviderNights(
    @Param("room_id", ParseIntPipe) room_id: number,
    @Query("from") from: string,
  ): Promise<PublicRoomProviderNights> {
    return this.occupancyService.getPublicRoomProviderNights(room_id, from);
  }

  /**
   * /reservar step 1 picker of a provider site (no room yet): 7 nights from
   * `from`, available if any room has an offer. Internal, like by-room.
   */
  @Get("by-site/:site_id/provider-nights")
  @UseGuards(InternalApiKeyGuard)
  getPublicSiteProviderNights(
    @Param("site_id", ParseIntPipe) site_id: number,
    @Query("from") from: string,
  ): Promise<PublicSiteProviderNights> {
    return this.occupancyService.getPublicSiteProviderNights(site_id, from);
  }

  @Get("public/rooms/:room_id/calendar")
  getPublicRoomCalendar(
    @Param("room_id", ParseIntPipe) room_id: number,
    @Query() range: DateRangeQueryDto,
  ): Promise<PublicRoomCalendarDto> {
    return this.reservationService.getPublicRoomCalendar(
      room_id,
      range.from,
      range.to,
    );
  }

  @Get("feedback/:token")
  getFeedbackSummary(
    @Param("token") token: string,
  ): Promise<FeedbackSummaryDto> {
    return this.feedbackService.getFeedbackSummary(token);
  }

  @Post("feedback/:token")
  submitFeedback(
    @Param("token") token: string,
    @Body() dto: SubmitFeedbackDto,
  ) {
    return this.feedbackService.submitFeedback(token, dto);
  }

  @Post("quote")
  async quote(@Body() quote_dto: QuoteReservationDto) {
    // F2: same pricing as checkout; internal checkout data is stripped.
    return toPublicQuote(
      await this.reservationService.quoteReservation(quote_dto),
    );
  }

  /**
   * Provider site, dates first: live price of every room for the stay.
   * Internal only (web proxy with X-Internal-Key): it queries the provider.
   */
  @Post("provider-room-prices")
  @UseGuards(InternalApiKeyGuard)
  providerRoomPrices(@Body() dto: ProviderRoomPricesDto) {
    return this.reservationService.providerRoomPrices(dto);
  }

  @Post("checkout")
  checkout(@Body() checkout_dto: CheckoutReservationDto) {
    return this.reservationService.checkout(checkout_dto);
  }

  @Post()
  @UseGuards(InternalApiKeyGuard)
  create(@Body() create_dto: CreateReservationDto) {
    return this.reservationService.create(create_dto);
  }

  @Post(":id/cancel")
  @UseGuards(InternalApiKeyGuard)
  cancelReservation(
    @Param("id", ParseIntPipe) id: number,
    @Body() dto: CancelReservationDto,
  ) {
    return this.lifecycleService.cancelReservation(id, dto);
  }

  @Post(":id/cancel-traveler")
  @UseGuards(InternalApiKeyGuard)
  cancelByTraveler(
    @Param("id", ParseIntPipe) id: number,
    @Body() dto: TravelerCancelReservationDto,
  ) {
    return this.refundService.cancelByTraveler(id, dto);
  }

  @Post(":id/exceptional-refund")
  @UseGuards(InternalApiKeyGuard)
  requestExceptionalRefund(
    @Param("id", ParseIntPipe) id: number,
    @Body() dto: ExceptionalRefundRequestDto,
  ) {
    return this.refundService.requestExceptionalRefund(id, dto);
  }

  @Post(":id/finalize")
  @UseGuards(InternalApiKeyGuard)
  finalizeReservation(
    @Param("id", ParseIntPipe) id: number,
    @Body() dto: FinalizeReservationDto,
  ) {
    return this.lifecycleService.finalizeReservation(id, dto.site_id);
  }

  /** Punto 6: host reports "No se presentó" (payout of this reservation blocked, V4P reviews). */
  @Post(":id/no-show")
  @UseGuards(InternalApiKeyGuard)
  reportNoShow(
    @Param("id", ParseIntPipe) id: number,
    @Body() dto: ReportNoShowDto,
  ) {
    return this.noShowService.reportByHost(id, dto.site_id, dto.note);
  }

  /**
   * Host "Comunicar imposibilidad de alojar": never cancels by itself; opens
   * a V4P review (payout of this reservation blocked).
   */
  @Post(":id/host-cannot-host")
  @UseGuards(InternalApiKeyGuard)
  reportHostCannotHost(
    @Param("id", ParseIntPipe) id: number,
    @Body() dto: ReportHostCannotHostDto,
  ) {
    return this.hostCannotHostService.reportByHost(
      id,
      dto.site_id,
      dto.reason,
      dto.description,
    );
  }

  /** Host activity history of one of its reservations (site from the PHP session). */
  @Get(":id/history")
  @UseGuards(InternalApiKeyGuard)
  history(
    @Param("id", ParseIntPipe) id: number,
    @Query("site_id", ParseIntPipe) siteId: number,
  ) {
    return this.historyService.getForHost(id, siteId);
  }

  @Get(":id")
  getPublicSummary(
    @Param("id", ParseIntPipe) id: number,
    @Query("session_id") sessionId?: string,
  ): Promise<ReservationPublicSummaryDto> {
    return this.reservationService.getPublicSummary(
      id,
      typeof sessionId === "string" ? sessionId : undefined,
    );
  }
}
