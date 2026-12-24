import {
  ArrayNotEmpty,
  IsArray,
  IsBoolean,
  IsEmail,
  IsEnum,
  IsNotEmpty,
  IsNumberString,
  IsObject,
  IsOptional,
  IsString,
  ValidateIf,
  ValidateNested,
  IsUUID,
  ArrayUnique,
  ArrayMaxSize,
  ArrayMinSize,
  IsUrl,
  IsInt,
  Min,
  ValidateBy,
  IsIn
} from 'class-validator';
import { REDIRECT_URI_VALIDATION_OPTIONS } from './redirect-uris.dto';
import { trim } from '@credebl/common/cast.helper';
import { applyDecorators } from '@nestjs/common';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { AutoAccept } from '@credebl/enum/enum';
import { IProofFormats } from '../interfaces/verification.interface';
import { ProofRequestType } from '../enum/verification.enum';
import {
  DEFAULT_MAX_PROOF_REQUEST_EXPIRES_IN_SECONDS,
  MIN_PROOF_REQUEST_EXPIRES_IN_SECONDS,
  PROOF_REQUEST_EXPIRY_MAX_SECONDS_ENV,
  getMaxProofRequestExpiresInSeconds
} from '@credebl/common/proof-request-expiry';

export {
  DEFAULT_MAX_PROOF_REQUEST_EXPIRES_IN_SECONDS,
  MIN_PROOF_REQUEST_EXPIRES_IN_SECONDS,
  PROOF_REQUEST_EXPIRY_MAX_SECONDS_ENV,
  getMaxProofRequestExpiresInSeconds
};

function MaxProofRequestExpiresInSeconds(): PropertyDecorator {
  return ValidateBy({
    name: 'maxProofRequestExpiresInSeconds',
    validator: {
      validate: (value): boolean => 'number' !== typeof value || value <= getMaxProofRequestExpiresInSeconds(),
      defaultMessage: (): string => `expiresInSeconds must be at most ${getMaxProofRequestExpiresInSeconds()}`
    }
  });
}

/** Optional expiresInSeconds, validated the same way on connection-based and out-of-band requests. */
function ExpiresInSecondsProperty(): PropertyDecorator {
  return applyDecorators(
    ApiPropertyOptional({
      type: Number,
      nullable: true,
      example: 1800,
      minimum: MIN_PROOF_REQUEST_EXPIRES_IN_SECONDS,
      description: `Seconds until the proof request expires. Omit (or null) to use the agent deployment default. The maximum depends on the deployment's purge settings (${DEFAULT_MAX_PROOF_REQUEST_EXPIRES_IN_SECONDS} by default). Out-of-range or non-integer values are rejected, never adjusted.`
    }),
    IsOptional(),
    IsInt({ message: 'expiresInSeconds must be a whole number of seconds' }),
    Min(MIN_PROOF_REQUEST_EXPIRES_IN_SECONDS, {
      message: `expiresInSeconds must be at least ${MIN_PROOF_REQUEST_EXPIRES_IN_SECONDS}`
    }),
    MaxProofRequestExpiresInSeconds()
  );
}

export class ProofRequestAttribute {
  @ValidateIf((obj) => obj.attributeNames === undefined)
  @IsNotEmpty()
  @IsString()
  attributeName?: string;

  @ValidateIf((obj) => obj.attributeName === undefined)
  @IsArray({ message: 'attributeNames must be an array' })
  @ArrayNotEmpty({ message: 'array can not be empty' })
  @IsString({ each: true })
  @IsNotEmpty({ each: true, message: 'each element cannot be empty' })
  attributeNames?: string[];

  @ApiPropertyOptional()
  @IsString()
  @IsOptional()
  @IsNotEmpty({ message: 'schemaId is required' })
  schemaId?: string;

  @ApiPropertyOptional()
  @ValidateIf((obj) => obj.value !== undefined || obj.condition !== undefined)
  @IsNotEmpty({ message: 'condition is required' })
  @IsString({ message: 'condition must be a string' })
  condition?: string;

  @ApiPropertyOptional()
  @ValidateIf((obj) => obj.condition !== undefined || obj.value !== undefined)
  @IsNotEmpty({ message: 'value is required' })
  @IsNumberString({}, { message: 'value must be a number' })
  value?: string;

  @ApiPropertyOptional()
  @IsString()
  @IsOptional()
  @IsNotEmpty({ message: 'credDefId is required' })
  credDefId?: string;
}

class ProofPayload {
  @ApiPropertyOptional()
  @IsString({ message: 'goalCode must be in string' })
  @IsNotEmpty({ message: 'please provide valid goalCode' })
  @IsOptional()
  goalCode: string;

  @ApiPropertyOptional()
  @IsString({ message: 'parentThreadId must be in string' })
  @IsNotEmpty({ message: 'please provide valid parentThreadId' })
  @IsOptional()
  parentThreadId?: string;

  @ApiPropertyOptional()
  @IsBoolean({ message: 'willConfirm must be in boolean' })
  @IsNotEmpty({ message: 'please provide valid willConfirm' })
  @IsOptional()
  willConfirm: boolean;

  @ApiPropertyOptional()
  @IsString({ message: 'protocolVersion must be in string' })
  @IsNotEmpty({ message: 'please provide valid protocol version' })
  @IsOptional()
  protocolVersion: string;

  @ExpiresInSecondsProperty()
  expiresInSeconds?: number | null;
}

/** A JSON Schema `const`: the one value the field must hold. */
function IsFilterConst(): PropertyDecorator {
  return ValidateBy({
    name: 'isFilterConst',
    validator: {
      validate: (value: unknown): boolean =>
        'string' === typeof value ||
        'boolean' === typeof value ||
        ('number' === typeof value && Number.isFinite(value)),
      defaultMessage: (): string => 'const must be a string, a number or a boolean'
    }
  });
}

export class Filter {
  @ApiProperty()
  @IsString({ message: 'type must be a string' })
  @IsNotEmpty({ message: 'type is required' })
  type: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString({ message: 'pattern must be a string' })
  @IsNotEmpty({ message: 'pattern must not be empty' })
  pattern?: string;

  @ApiPropertyOptional({
    description: 'The one value the field must hold.',
    oneOf: [{ type: 'string' }, { type: 'number' }, { type: 'boolean' }]
  })
  @IsOptional()
  @IsFilterConst()
  const?: string | number | boolean;
}

// Presentation Exchange v1 field properties only: the agent validates a definition whose descriptors carry a schema as
// v1, and refuses a field `name` or `optional` there, so neither is kept here.
export class Fields {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString({ message: 'id must be a string' })
  @IsNotEmpty({ message: 'id must not be empty' })
  id?: string;

  @ApiProperty()
  @IsArray()
  @IsNotEmpty({ message: 'path is required' })
  path: string[];

  @ApiPropertyOptional({ description: 'Why the field is asked for.' })
  @IsOptional()
  @IsString({ message: 'purpose must be a string' })
  @IsNotEmpty({ message: 'purpose must not be empty' })
  purpose?: string;

  @ApiProperty()
  @IsOptional()
  @IsNotEmpty({ message: 'filter is required' })
  @ValidateNested()
  @Type(() => Filter)
  filter: Filter;
}

export class Constraints {
  @ApiProperty({ type: () => [Fields] })
  @IsOptional()
  @IsNotEmpty({ message: 'Fields are required' })
  @ValidateNested()
  @Type(() => Fields)
  fields: Fields[];

  @ApiPropertyOptional({ enum: ['required', 'preferred'] })
  @IsOptional()
  @IsIn(['required', 'preferred'], { message: 'limit_disclosure must be required or preferred' })
  // eslint-disable-next-line camelcase
  limit_disclosure?: 'required' | 'preferred';
}

export class Schema {
  @ApiProperty()
  @IsNotEmpty({ message: 'uri is required' })
  @IsString()
  uri: string;
}
export class InputDescriptors {
  @ApiProperty()
  @IsNotEmpty({ message: 'id is required' })
  @IsString()
  id: string;

  @ApiProperty()
  @IsString()
  @IsOptional()
  @IsNotEmpty({ message: 'name is required' })
  name: string;

  @ApiProperty()
  @IsString()
  @IsOptional()
  @IsNotEmpty({ message: 'purpose is required' })
  purpose: string;

  @ApiProperty({ type: () => [Schema] })
  @IsNotEmpty({ message: 'schema is required' })
  @ValidateNested()
  @Type(() => Schema)
  schema: Schema[];

  @ApiProperty({ type: () => Constraints })
  @IsOptional()
  @IsNotEmpty({ message: 'Constraints are required' })
  @ValidateNested()
  @Type(() => Constraints)
  constraints: Constraints;
}

export class ProofRequestPresentationDefinition {
  @ApiProperty()
  @IsString()
  @IsNotEmpty({ message: 'id is required' })
  id: string;

  @IsString()
  @IsOptional()
  name: string;

  @ApiPropertyOptional()
  @IsString()
  @IsOptional()
  purpose?: string;

  @ApiProperty({ type: () => [InputDescriptors] })
  @IsArray({ message: 'inputDescriptors must be an array' })
  @IsNotEmpty({ message: 'inputDescriptors is required' })
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => InputDescriptors)
  // eslint-disable-next-line camelcase
  input_descriptors: InputDescriptors[];
}

export class ProofRequestAttributeDto {
  @ApiProperty({
    example: [
      {
        attributeName: 'attributeName',
        condition: '>=',
        value: 'predicates',
        credDefId: 'string',
        schemaId: 'string'
      }
    ],
    type: () => [ProofRequestAttribute]
  })
  @IsArray({ message: 'attributes must be in array' })
  @ValidateNested({ each: true })
  @IsObject({ each: true })
  @IsNotEmpty({ message: 'please provide valid attributes' })
  @Type(() => ProofRequestAttribute)
  attributes?: ProofRequestAttribute[];
}

export class IndyDto {
  @ApiProperty({
    example: {
      attributes: [
        {
          attributeName: 'attributeName',
          condition: '>=',
          value: 'predicates',
          credDefId: 'string',
          schemaId: 'string'
        }
      ]
    },
    type: () => [ProofRequestAttributeDto]
  })
  @ValidateNested()
  @IsObject({ each: true })
  @IsNotEmpty({ message: 'please provide valid attributes' })
  @Type(() => ProofRequestAttributeDto)
  indy: ProofRequestAttributeDto;
}

export class RequestProofDtoBase extends ProofPayload {
  @ApiProperty({
    example: {
      indy: {
        attributes: [
          {
            attributeName: 'attributeName',
            condition: '>=',
            value: 'predicates',
            credDefId: 'string',
            schemaId: 'string'
          }
        ]
      }
    },
    type: () => [IndyDto]
  })
  @IsOptional()
  @ValidateNested()
  @IsObject({ message: 'ProofFormatDto must be an object' })
  @IsNotEmpty({ message: 'ProofFormatDto must not be empty' })
  @Type(() => IndyDto)
  proofFormats?: IndyDto;

  @ApiProperty({
    example: {
      id: '32f54163-7166-48f1-93d8-ff217bdb0653',
      purpose: 'Used for KYC verification.',
      // eslint-disable-next-line camelcase
      input_descriptors: [
        {
          id: 'healthcare_input_1',
          name: 'Medical History',
          schema: [
            {
              uri: 'https://health-schemas.org/1.0.1/medical_history.json'
            }
          ],
          constraints: {
            fields: [
              {
                path: ['$.credentialSubject.PatientID']
              }
            ]
          }
        }
      ]
    },
    type: () => [ProofRequestPresentationDefinition]
  })
  @IsOptional()
  @ValidateNested()
  @IsObject({ message: 'presentationDefinition must be an object' })
  @IsNotEmpty({ message: 'presentationDefinition must not be empty' })
  @Type(() => ProofRequestPresentationDefinition)
  presentationDefinition?: ProofRequestPresentationDefinition;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString({ message: 'comment must be in string' })
  comment: string;

  type: ProofRequestType;

  orgId: string;

  @ApiPropertyOptional({ enum: AutoAccept })
  @IsString({ message: 'auto accept proof must be in string' })
  @IsNotEmpty({ message: 'please provide valid auto accept proof' })
  @IsOptional()
  @IsEnum(AutoAccept, {
    message: `Invalid auto accept proof. It should be one of: ${Object.values(AutoAccept).join(', ')}`
  })
  autoAcceptProof: AutoAccept;
  version: string;
}
export class RequestProofDtoV1 extends RequestProofDtoBase {
  @ApiProperty({
    example: '32f54163-7166-48f1-93d8-ff217bdb0653'
  })
  @IsNotEmpty({ message: 'connectionId is required' })
  @IsString({ message: 'connectionId must be a string' })
  @IsUUID()
  connectionId: string;
}

export class RequestProofDtoV2 extends RequestProofDtoBase {
  @ApiProperty({
    example: ['32f54163-7166-48f1-93d8-ff217bdb0653']
  })
  @IsNotEmpty({ each: true, message: 'connectionId array elements must not be empty' })
  @IsArray({ message: 'connectionId must be an array' })
  @ArrayMinSize(1, { message: 'connectionId must contain at least 1 element' })
  @ArrayMaxSize(Number(process.env.PROOF_REQ_CONN_LIMIT), {
    message: `Limit reached (${process.env.PROOF_REQ_CONN_LIMIT} connections max).`
  })
  @IsUUID('all', { each: true, message: 'Each connectionId must be a valid UUID' })
  connectionId: string[];
}

export class OutOfBandRequestProof extends ProofPayload {
  @ApiProperty({
    example: [
      {
        attributeName: 'attributeName',
        condition: '>=',
        value: 'predicates',
        credDefId: '',
        schemaId: ''
      }
    ],
    type: () => [ProofRequestAttribute]
  })
  @IsArray({ message: 'attributes must be in array' })
  @ValidateNested({ each: true })
  @IsObject({ each: true })
  @IsNotEmpty({ message: 'please provide valid attributes' })
  @Type(() => ProofRequestAttribute)
  attributes: ProofRequestAttribute[];

  @ApiProperty()
  @IsEmail({}, { message: 'Please provide a valid email' })
  @IsNotEmpty({ message: 'Email is required' })
  @Transform(({ value }) => trim(value))
  @IsString({ each: true, message: 'Each emailId in the array should be a string' })
  @IsOptional()
  emailId?: string | string[];

  @ApiProperty()
  @IsOptional()
  comment: string;
  orgId: string;

  @ApiPropertyOptional()
  @IsString({ message: 'auto accept proof must be in string' })
  @IsNotEmpty({ message: 'please provide valid auto accept proof' })
  @IsOptional()
  @IsEnum(AutoAccept, {
    message: `Invalid auto accept proof. It should be one of: ${Object.values(AutoAccept).join(', ')}`
  })
  autoAcceptProof: string;
}

export class SendProofRequestPayload {
  @ApiPropertyOptional()
  @IsOptional()
  @IsNotEmpty({ message: 'Please provide valid goal code' })
  @IsString({ message: 'goal code should be string' })
  goalCode?: string;

  @ApiPropertyOptional()
  @IsString({ message: 'protocolVersion must be in string' })
  @IsNotEmpty({ message: 'please provide valid protocol version' })
  @IsOptional()
  protocolVersion: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString({ message: 'comment must be in string' })
  comment: string;

  @ApiProperty({
    example: {
      indy: {
        name: 'Verify national identity',
        version: '1.0',
        // eslint-disable-next-line camelcase
        requested_attributes: {
          verifynameAddress: {
            names: ['name', 'address'],
            // eslint-disable-next-line camelcase
            restrictions: [{ schema_id: 'KU583UbI4yAKfaBTSz1rqG:2:National ID:1.0.0' }]
          },
          verifyBirthPlace: {
            name: 'Place',
            // eslint-disable-next-line camelcase
            restrictions: [{ schema_id: 'KU583UbI4yAKfaBTSz1rqG:2:Birth Certificate:1.0.0' }]
          }
        },
        // eslint-disable-next-line camelcase
        requested_predicates: {}
      }
    }
  })
  @IsObject({ each: true })
  @IsNotEmpty({ message: 'please provide valid proofFormat' })
  @IsOptional()
  proofFormats?: IProofFormats;

  @ApiProperty({
    example: {
      id: '32f54163-7166-48f1-93d8-ff217bdb0653',
      purpose: 'Used for KYC verification.',
      inputDescriptors: [
        {
          id: 'banking_input_1',
          name: 'Bank Account Information',
          schema: [
            {
              uri: 'https://bank-schemas.org/1.0.0/accounts.json'
            }
          ],
          constraints: {
            fields: [
              {
                path: ['$.issuer.id'],
                filter: {
                  type: 'string',
                  pattern: 'did:example:123|did:example:456'
                }
              }
            ]
          }
        }
      ]
    },
    type: () => [ProofRequestPresentationDefinition]
  })
  @IsOptional()
  @ValidateNested()
  @IsObject({ message: 'presentationDefinition must be an object' })
  @IsNotEmpty({ message: 'presentationDefinition must not be empty' })
  @Type(() => ProofRequestPresentationDefinition)
  presentationDefinition?: ProofRequestPresentationDefinition;

  type: string;

  @ApiPropertyOptional()
  @IsString({ message: 'auto accept proof must be in string' })
  @IsNotEmpty({ message: 'please provide from valid auto accept proof options' })
  @IsOptional()
  @IsEnum(AutoAccept, {
    message: `Invalid auto accept proof. It should be one of: ${Object.values(AutoAccept).join(', ')}`
  })
  autoAcceptProof: AutoAccept;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString({ message: 'label must be in string' })
  label: string;

  // TODO: [Credo-ts] Issue with parentThreadId in creating an OOB proof request.
  // This causes failures in OOB connection establishment.
  // @ApiPropertyOptional()
  // @IsOptional()
  // @IsUUID()
  // @IsNotEmpty({ message: 'please provide valid parentThreadId' })
  // parentThreadId: string;

  @ApiProperty({ example: true })
  @IsBoolean()
  @IsOptional()
  @IsNotEmpty({ message: 'Please provide the flag for shorten url' })
  isShortenUrl?: boolean;

  @ApiPropertyOptional()
  @IsEmail({}, { each: true, message: 'Please provide a valid email' })
  @ArrayNotEmpty({ message: 'Email array must not be empty' })
  @ArrayUnique({ message: 'Duplicate emails are not allowed' })
  @ArrayMaxSize(Number(process.env.OOB_BATCH_SIZE), {
    message: `Limit reached (${process.env.OOB_BATCH_SIZE} proof request max).`
  })
  @IsArray()
  @IsString({ each: true, message: 'Each emailId in the array should be a string' })
  @IsOptional()
  emailId: string[];

  @ApiPropertyOptional({ default: true })
  @IsOptional()
  @IsNotEmpty({ message: 'please provide valid value for reuseConnection' })
  @IsBoolean({ message: 'reuseConnection must be a boolean' })
  reuseConnection?: boolean;

  @ApiPropertyOptional({
    example: 'https://relying-party.example/return',
    description:
      'Where the wallet returns the holder after a same-device proof. Must match a redirect URI registered for the organization. If the response has no returnUrl, the redirect could not be set up (for example the result store was unavailable): treat the request as cross-device.'
  })
  @IsOptional()
  @Transform(({ value }) => trim(value))
  @IsUrl(REDIRECT_URI_VALIDATION_OPTIONS, { message: 'redirectUri must be a valid http(s) URL' })
  redirectUri?: string;

  @ExpiresInSecondsProperty()
  expiresInSeconds?: number | null;
}
