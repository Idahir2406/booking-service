import type { Request } from "express";

import { CanActivate, ExecutionContext, Injectable } from "@nestjs/common";

import { ProviderManagedSiteService } from "../services/provider-managed-site.service";

/**
 * Rejects wizard routes a provider profile must not use (units, prices,
 * booking settings / availability / cancellation, publish) with
 * 409 { code: 'provider_managed' }. Reads the `siteId` route param; a route
 * without it, or a non-numeric one, is left to ParseIntPipe.
 */
@Injectable()
export class ProviderManagedGuard implements CanActivate {
  constructor(private readonly sites: ProviderManagedSiteService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<Request>();
    const raw = request.params?.siteId;
    const siteId = typeof raw === "string" && /^\d+$/.test(raw) ? Number(raw) : null;
    if (siteId === null) {
      return true;
    }
    await this.sites.assertNotProvider(siteId);
    return true;
  }
}
