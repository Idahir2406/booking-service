import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  GoneException,
  HttpException,
  NotFoundException,
  UnprocessableEntityException,
} from "@nestjs/common";

import { CLAIM_ERROR, type ClaimError } from "./provider-claim";

const MESSAGES: Readonly<Record<ClaimError, string>> = {
  [CLAIM_ERROR.SITE_NOT_FOUND]: "El alojamiento no existe.",
  [CLAIM_ERROR.PROPERTY_NOT_FOUND]:
    "Este alojamiento no está vinculado al proveedor.",
  [CLAIM_ERROR.INVALID_EMAIL]: "El email no es válido.",
  [CLAIM_ERROR.EMAIL_IN_USE_BY_SITE]:
    "Ese email ya es el de acceso de otro alojamiento.",
  [CLAIM_ERROR.INVITATION_ACTIVE]:
    "Ya hay una invitación en curso. Usa Reenviar.",
  [CLAIM_ERROR.INVITATION_NOT_FOUND]:
    "Este alojamiento no tiene invitaciones.",
  [CLAIM_ERROR.SITE_ALREADY_CLAIMED]:
    "El alojamiento ya tiene una cuenta de anfitrión.",
  [CLAIM_ERROR.NOT_SUBMITTED]: "No hay nada pendiente de revisión.",
  [CLAIM_ERROR.INVALID_REASON]: "Escribe el motivo (mínimo 5 caracteres).",
  [CLAIM_ERROR.DOG_POLICY_MISSING]:
    "El hotel todavía no ha completado la política de perros.",
  [CLAIM_ERROR.INVALID_TOKEN]: "El enlace no es válido.",
  [CLAIM_ERROR.EXPIRED_TOKEN]: "El enlace ha caducado.",
  [CLAIM_ERROR.USED_TOKEN]: "El enlace ya se ha usado.",
  [CLAIM_ERROR.REVOKED_TOKEN]: "El enlace ya no es válido.",
  [CLAIM_ERROR.WEAK_PASSWORD]: "La contraseña no es válida.",
  [CLAIM_ERROR.INVALID_NAME]: "Escribe tu nombre.",
  [CLAIM_ERROR.EXISTING_PASSWORD_REQUIRED]:
    "Ya tienes una cuenta con este email: escribe tu contraseña actual.",
  [CLAIM_ERROR.EMAIL_IN_USE_BY_TRAVELER]:
    "Este email ya se usa en una cuenta de viajero.",
  [CLAIM_ERROR.ACCOUNT_HAS_SITE]:
    "La cuenta de este email ya tiene un alojamiento asignado.",
  [CLAIM_ERROR.FORBIDDEN]: "No puedes gestionar este alojamiento.",
  [CLAIM_ERROR.NOT_PROVIDER]: "Este alojamiento no es una ficha de proveedor.",
  [CLAIM_ERROR.INVALID_STATE]: "La ficha no está en un estado que lo permita.",
  [CLAIM_ERROR.INVALID_WHAT]: "Cambio desconocido.",
};

const STATUS: Readonly<Record<ClaimError, number>> = {
  [CLAIM_ERROR.SITE_NOT_FOUND]: 404,
  [CLAIM_ERROR.PROPERTY_NOT_FOUND]: 404,
  [CLAIM_ERROR.INVALID_EMAIL]: 400,
  [CLAIM_ERROR.EMAIL_IN_USE_BY_SITE]: 409,
  [CLAIM_ERROR.INVITATION_ACTIVE]: 409,
  [CLAIM_ERROR.INVITATION_NOT_FOUND]: 404,
  [CLAIM_ERROR.SITE_ALREADY_CLAIMED]: 409,
  [CLAIM_ERROR.NOT_SUBMITTED]: 409,
  [CLAIM_ERROR.INVALID_REASON]: 400,
  [CLAIM_ERROR.DOG_POLICY_MISSING]: 422,
  [CLAIM_ERROR.INVALID_TOKEN]: 404,
  [CLAIM_ERROR.EXPIRED_TOKEN]: 410,
  [CLAIM_ERROR.USED_TOKEN]: 410,
  [CLAIM_ERROR.REVOKED_TOKEN]: 410,
  [CLAIM_ERROR.WEAK_PASSWORD]: 400,
  [CLAIM_ERROR.INVALID_NAME]: 400,
  [CLAIM_ERROR.EXISTING_PASSWORD_REQUIRED]: 409,
  [CLAIM_ERROR.EMAIL_IN_USE_BY_TRAVELER]: 409,
  [CLAIM_ERROR.ACCOUNT_HAS_SITE]: 409,
  [CLAIM_ERROR.FORBIDDEN]: 403,
  [CLAIM_ERROR.NOT_PROVIDER]: 409,
  [CLAIM_ERROR.INVALID_STATE]: 409,
  [CLAIM_ERROR.INVALID_WHAT]: 400,
};

/** HttpException with body { code, message } (PHP reads `code`). */
export function claimException(
  code: ClaimError,
  message: string = MESSAGES[code],
): HttpException {
  const body = { code, message };
  switch (STATUS[code]) {
    case 400: {
      return new BadRequestException(body);
    }
    case 403: {
      return new ForbiddenException(body);
    }
    case 404: {
      return new NotFoundException(body);
    }
    case 410: {
      return new GoneException(body);
    }
    case 422: {
      return new UnprocessableEntityException(body);
    }
    default: {
      return new ConflictException(body);
    }
  }
}

/** `code` of a claim HttpException (tests / callers). */
export function claimErrorCode(error: unknown): string | null {
  if (!(error instanceof HttpException)) {
    return null;
  }
  const response = error.getResponse();
  return typeof response === "object" &&
    response !== null &&
    "code" in response &&
    typeof (response as { code: unknown }).code === "string"
    ? (response as { code: string }).code
    : null;
}
