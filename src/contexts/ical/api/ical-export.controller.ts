import type { Response } from "express";

import {
  Controller,
  Get,
  Headers,
  NotFoundException,
  Param,
  ParseIntPipe,
  Res,
} from "@nestjs/common";

import { IcalExportService } from "../services/ical-export.service";

function matchesEtag(header: string | undefined, etag: string): boolean {
  if (!header) {
    return false;
  }
  return header
    .split(",")
    .map(value => value.trim().replace(/^W\//, ""))
    .some(value => value === etag || value === "*");
}

/**
 * PUBLIC (no X-Internal-Key): the .ics an external channel (Airbnb,
 * Booking, VRBO...) polls. The secret token in the path is the only
 * credential; a wrong token is a 404. Raw text/calendar body (bypasses the
 * JSON envelope of ResponseInterceptor through @Res).
 */
@Controller({
  path: "ical",
  version: "1",
})
export class IcalExportController {
  constructor(private readonly exportService: IcalExportService) {}

  @Get("rooms/:roomId/:token.ics")
  async exportRoom(
    @Param("roomId", ParseIntPipe) roomId: number,
    @Param("token") token: string,
    @Headers("if-none-match") ifNoneMatch: string | undefined,
    @Res() response: Response,
  ): Promise<void> {
    const file = await this.exportService.renderRoom(roomId, token);
    if (!file) {
      throw new NotFoundException();
    }
    response.setHeader("Cache-Control", "public, max-age=900");
    response.setHeader("ETag", file.etag);
    response.setHeader("X-Content-Type-Options", "nosniff");
    if (matchesEtag(ifNoneMatch, file.etag)) {
      response.status(304).end();
      return;
    }
    response.setHeader("Content-Type", "text/calendar; charset=utf-8");
    response.setHeader(
      "Content-Disposition",
      `inline; filename="viajes4patas-${roomId}.ics"`,
    );
    response.status(200).send(file.body);
  }
}
