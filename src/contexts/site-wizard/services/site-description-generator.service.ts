import type { DescriptionFacts } from "../utils/site-description-facts";

import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  Optional,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { MoreThan, Repository } from "typeorm";
import { z } from "zod";

import { CatalogsService } from "@/contexts/catalogs/services/catalogs.service";
import { ClaudeStructuredClient } from "@/contexts/shared/ai/claude-structured.client";
import { envs } from "@/contexts/shared/configs/envs";

import {
  DESCRIPTION_GENERATION_STATUS,
  SiteDescriptionGenerationEntity,
} from "../entities/site-description-generation.entity";
import {
  CONTENT_LIMITS,
  htmlToPlainText,
  sanitizeRichText,
  truncatePlain,
} from "../utils/site-content.utils";
import {
  buildDescriptionFacts,
  DESCRIPTION_SYSTEM_PROMPT,
  hasEnoughDescriptionData,
} from "../utils/site-description-facts";
import { SiteDogPolicyWizardService } from "./site-dog-policy-wizard.service";
import { SiteServicesWizardService } from "./site-services-wizard.service";
import { SiteUnitsWizardService } from "./site-units-wizard.service";
import { SiteWizardService } from "./site-wizard.service";

export const DESCRIPTION_GENERATOR_CONFIG = Symbol(
  "DESCRIPTION_GENERATOR_CONFIG",
);

export interface DescriptionGeneratorConfig {
  enabled: boolean;
  model: string;
  timeoutMs: number;
}

export function descriptionGeneratorConfigFromEnv(): DescriptionGeneratorConfig {
  return {
    enabled: envs.CLAUDE_DESCRIPTION_ENABLED,
    model: envs.CLAUDE_DESCRIPTION_MODEL,
    timeoutMs: envs.CLAUDE_DESCRIPTION_TIMEOUT_MS,
  };
}

export const DESCRIPTION_GENERATION_LIMITS = {
  PER_HOUR: 5,
  PER_DAY: 20,
  HOUR_MS: 60 * 60 * 1000,
  DAY_MS: 24 * 60 * 60 * 1000,
  MAX_OUTPUT_TOKENS: 4000,
} as const;

export const DESCRIPTION_GENERATION_ERROR = {
  RATE_LIMITED: "generation_rate_limited",
  NOT_ENOUGH_DATA: "generation_not_enough_data",
  UNAVAILABLE: "generation_unavailable",
} as const;

const GeneratedDescriptionSchema = z.object({
  description_short: z.string(),
  description_long_html: z.string(),
});

const BODY_KEYS = new Set(["user_id", "description_short", "description_long"]);

export interface GenerateDescriptionInput {
  user_id: number | null;
  description_short: string | null;
  description_long: string | null;
}

export interface GeneratedDescription {
  /** Plain text, <= CONTENT_LIMITS.SHORT_MAX. */
  description_short: string;
  /** Sanitized HTML (p, br, strong, em, ul, ol, li). */
  description_long: string;
  limits: { hour_remaining: number; day_remaining: number };
}

function optionalText(
  body: Record<string, unknown>,
  key: string,
  max: number,
  errors: string[],
): string | null {
  const value = body[key];
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== "string") {
    errors.push(`${key}: must be a string`);
    return null;
  }
  if (value.length > max) {
    errors.push(`${key}: max ${max} characters`);
    return null;
  }
  return value;
}

/** Body of POST content/generate: { user_id?, description_short?, description_long? }. */
export function parseGenerateDescriptionInput(
  body: unknown,
):
  | { ok: true; value: GenerateDescriptionInput }
  | { ok: false; errors: string[] } {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return { ok: false, errors: ["body: must be an object"] };
  }
  const record = body as Record<string, unknown>;
  const errors = Object.keys(record)
    .filter(key => !BODY_KEYS.has(key))
    .map(key => `${key}: unknown field`);
  let userId: number | null = null;
  if (record.user_id !== undefined && record.user_id !== null) {
    if (!Number.isInteger(record.user_id) || Number(record.user_id) < 1) {
      errors.push("user_id: must be a positive integer");
    } else {
      userId = Number(record.user_id);
    }
  }
  const short = optionalText(
    record,
    "description_short",
    CONTENT_LIMITS.SHORT_MAX,
    errors,
  );
  const long = optionalText(
    record,
    "description_long",
    CONTENT_LIMITS.LONG_MAX,
    errors,
  );
  if (errors.length > 0) {
    return { ok: false, errors };
  }
  return {
    ok: true,
    value: {
      user_id: userId,
      description_short: short,
      description_long: long,
    },
  };
}

/**
 * Wizard step 5 "Generar con IA": drafts both descriptions with Claude from
 * the data of steps 1-4 (+ the current texts as host notes). Does NOT save:
 * the page fills the fields and its autosave stores them. Per-site limits
 * (5/h, 20/24 h) counted in site_description_generations.
 */
@Injectable()
export class SiteDescriptionGeneratorService {
  private readonly logger = new Logger(SiteDescriptionGeneratorService.name);

  constructor(
    @InjectRepository(SiteDescriptionGenerationEntity)
    private readonly generations: Repository<SiteDescriptionGenerationEntity>,
    private readonly wizard: SiteWizardService,
    private readonly units: SiteUnitsWizardService,
    private readonly dogPolicy: SiteDogPolicyWizardService,
    private readonly services: SiteServicesWizardService,
    private readonly catalogs: CatalogsService,
    private readonly claude: ClaudeStructuredClient,
    @Optional()
    @Inject(DESCRIPTION_GENERATOR_CONFIG)
    private readonly config: DescriptionGeneratorConfig = descriptionGeneratorConfigFromEnv(),
  ) {}

  async generate(
    siteId: number,
    body: unknown,
    now: Date = new Date(),
  ): Promise<GeneratedDescription> {
    const parsed = parseGenerateDescriptionInput(body);
    if (!parsed.ok) {
      throw new BadRequestException(parsed.errors);
    }
    if (!this.config.enabled || !this.claude.configured) {
      throw this.unavailable();
    }
    const state = await this.wizard.getState(siteId);
    if (!hasEnoughDescriptionData(state.property)) {
      throw new UnprocessableEntityException({
        code: DESCRIPTION_GENERATION_ERROR.NOT_ENOUGH_DATA,
        message:
          "Completa el nombre y la población antes de generar la descripción.",
      });
    }
    const usage = await this.assertWithinLimits(siteId, now);

    const [units, dogPolicy, services, catalog] = await Promise.all([
      this.units.list(siteId),
      this.dogPolicy.get(siteId),
      this.services.get(siteId),
      this.catalogs.getSiteFormCatalog("es"),
    ]);
    const facts: DescriptionFacts = buildDescriptionFacts({
      property: state.property,
      units,
      dogPolicy,
      services,
      catalog,
      currentShort: parsed.value.description_short,
      currentLong: parsed.value.description_long,
    });

    const attempt = await this.generations.save(
      this.generations.create({
        site_id: siteId,
        user_id: parsed.value.user_id,
        status: DESCRIPTION_GENERATION_STATUS.PENDING,
        model: this.config.model,
        error: null,
      }),
    );
    const response = await this.claude.complete({
      model: this.config.model,
      system: DESCRIPTION_SYSTEM_PROMPT,
      user: JSON.stringify(facts, null, 2),
      schema: GeneratedDescriptionSchema,
      maxTokens: DESCRIPTION_GENERATION_LIMITS.MAX_OUTPUT_TOKENS,
      timeoutMs: this.config.timeoutMs,
      // The host is waiting: no retry (PHP waits ~40 s in total).
      maxRetries: 0,
    });

    const result = response.ok ? toGenerated(response.data) : null;
    let error: string | null = response.ok ? null : response.error;
    if (response.ok && !result) {
      error = "empty_output";
    }
    await this.generations.update(attempt.id, {
      status: result
        ? DESCRIPTION_GENERATION_STATUS.OK
        : DESCRIPTION_GENERATION_STATUS.FAILED,
      error: error?.slice(0, 64) ?? null,
    });
    if (!result) {
      this.logger.warn(
        `Description generation failed for site ${siteId}: ${error ?? ""}`,
      );
      throw this.unavailable();
    }
    return {
      ...result,
      limits: {
        hour_remaining: Math.max(
          0,
          DESCRIPTION_GENERATION_LIMITS.PER_HOUR - usage.hour - 1,
        ),
        day_remaining: Math.max(
          0,
          DESCRIPTION_GENERATION_LIMITS.PER_DAY - usage.day - 1,
        ),
      },
    };
  }

  /** 429 with retry_after_seconds when a window is full. */
  private async assertWithinLimits(
    siteId: number,
    now: Date,
  ): Promise<{ hour: number; day: number }> {
    const dayStart = new Date(
      now.getTime() - DESCRIPTION_GENERATION_LIMITS.DAY_MS,
    );
    const hourStart = new Date(
      now.getTime() - DESCRIPTION_GENERATION_LIMITS.HOUR_MS,
    );
    const rows = await this.generations.find({
      select: { id: true, created_at: true },
      where: { site_id: siteId, created_at: MoreThan(dayStart) },
      order: { created_at: "ASC" },
    });
    const day = rows.map(row => new Date(row.created_at).getTime());
    const hour = day.filter(time => time > hourStart.getTime());

    let retryAt: number | null = null;
    if (day.length >= DESCRIPTION_GENERATION_LIMITS.PER_DAY) {
      retryAt =
        day[day.length - DESCRIPTION_GENERATION_LIMITS.PER_DAY] +
        DESCRIPTION_GENERATION_LIMITS.DAY_MS;
    } else if (hour.length >= DESCRIPTION_GENERATION_LIMITS.PER_HOUR) {
      retryAt =
        hour[hour.length - DESCRIPTION_GENERATION_LIMITS.PER_HOUR] +
        DESCRIPTION_GENERATION_LIMITS.HOUR_MS;
    }
    if (retryAt !== null) {
      const retryAfter = Math.max(
        1,
        Math.ceil((retryAt - now.getTime()) / 1000),
      );
      throw new HttpException(
        {
          code: DESCRIPTION_GENERATION_ERROR.RATE_LIMITED,
          message: `Has alcanzado el límite de generaciones. Vuelve a intentarlo en ${Math.ceil(retryAfter / 60)} min.`,
          retry_after_seconds: retryAfter,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    return { hour: hour.length, day: day.length };
  }

  private unavailable(): ServiceUnavailableException {
    return new ServiceUnavailableException({
      code: DESCRIPTION_GENERATION_ERROR.UNAVAILABLE,
      message:
        "No se pudo generar la descripción. Inténtalo de nuevo en unos minutos.",
    });
  }
}

/** Model output -> stored formats (limits of PUT content). null = unusable. */
export function toGenerated(output: {
  description_short: string;
  description_long_html: string;
}): { description_short: string; description_long: string } | null {
  const long = sanitizeRichText(output.description_long_html);
  const longPlain = htmlToPlainText(long);
  if (longPlain === "" || long.length > CONTENT_LIMITS.LONG_MAX) {
    return null;
  }
  const shortPlain = htmlToPlainText(output.description_short);
  return {
    description_short: truncatePlain(
      shortPlain === "" ? longPlain : shortPlain,
      CONTENT_LIMITS.SHORT_MAX,
    ),
    description_long: long,
  };
}
