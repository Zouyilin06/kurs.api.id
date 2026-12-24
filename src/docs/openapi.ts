export const openApiSpec = {
  openapi: "3.1.0",
  info: {
    title: "kurs.api.id — Bank BCA & Indonesian FX Rate API",
    version: "0.1.0",
    description:
      "Indicative foreign exchange rate snapshots parsed from public bank rate pages (starting with Bank BCA). Unofficial and not affiliated with PT Bank Central Asia Tbk.",
  },
  servers: [
    {
      url: "https://api.cekkurs.my.id",
      description: "Production API (Custom Domain)",
    },
    {
      url: "https://cekkurs.my.id",
      description: "Production Dashboard & API (Custom Domain)",
    },
    {
      url: "https://kurs-api-id.wilsondharmazou.workers.dev",
      description: "Production (workers.dev fallback)",
    },
  ],
  tags: [
    { name: "System", description: "Health and service status" },
    { name: "Banks", description: "Supported banks and sync health" },
    { name: "Rates", description: "Current and historical FX rates" },
    { name: "Convert", description: "Currency conversion calculator" },
  ],
  paths: {
    "/health": {
      get: {
        tags: ["System"],
        summary: "Service and database health check",
        description:
          "Verifies D1 connectivity and reports freshness/health metrics for each configured bank.",
        responses: {
          "200": {
            description: "Health status payload",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    ok: { type: "boolean", example: true },
                    status: { type: "string", enum: ["ok", "degraded"] },
                    db: { type: "string", example: "ok" },
                    banks: {
                      type: "object",
                      additionalProperties: {
                        $ref: "#/components/schemas/BankHealth",
                      },
                    },
                  },
                },
              },
            },
          },
          "500": {
            description: "Database or internal error",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ErrorResponse" },
              },
            },
          },
        },
      },
    },
    "/v1/banks": {
      get: {
        tags: ["Banks"],
        summary: "List supported banks",
        description:
          "Returns all configured banks with sync status, staleness flag, and available currency codes.",
        responses: {
          "200": {
            description: "List of banks",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    ok: { type: "boolean", example: true },
                    data: {
                      type: "array",
                      items: { $ref: "#/components/schemas/BankSummary" },
                    },
                    meta: { $ref: "#/components/schemas/Meta" },
                  },
                },
              },
            },
          },
        },
      },
    },
    "/v1/rates": {
      get: {
        tags: ["Rates"],
        summary: "Query current FX rates",
        description:
          "Returns normalized current FX rates. Supports filtering by bank, currency (aliases RMB/CNY resolve to CNH for BCA), and rate type. Includes ETag support.",
        parameters: [
          {
            name: "bank",
            in: "query",
            required: false,
            schema: { type: "string", default: "bca" },
            description: "Bank code (e.g. bca)",
          },
          {
            name: "currency",
            in: "query",
            required: false,
            schema: { type: "string", example: "CNH" },
            description:
              "ISO currency code. For BCA, RMB and CNY automatically resolve to CNH.",
          },
          {
            name: "type",
            in: "query",
            required: false,
            schema: { $ref: "#/components/schemas/RateType" },
            description: "Filter to a specific rate tier",
          },
        ],
        responses: {
          "200": {
            description: "Array of current FX rates",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    ok: { type: "boolean", example: true },
                    data: {
                      type: "array",
                      items: { $ref: "#/components/schemas/CurrentRate" },
                    },
                    meta: { $ref: "#/components/schemas/Meta" },
                  },
                },
              },
            },
          },
          "304": { description: "Not Modified (matching If-None-Match ETag)" },
          "400": {
            description: "Invalid query parameter",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ErrorResponse" },
              },
            },
          },
        },
      },
    },
    "/v1/rates/{bank}/{currency}": {
      get: {
        tags: ["Rates"],
        summary: "Get all tiers for a single bank currency",
        description:
          "Returns e_rate, tt_counter, and bank_notes buy/sell/spread for the requested currency. Supports optional offset_idr estimation (e.g., myBCA offset).",
        parameters: [
          {
            name: "bank",
            in: "path",
            required: true,
            schema: { type: "string", example: "bca" },
          },
          {
            name: "currency",
            in: "path",
            required: true,
            schema: { type: "string", example: "CNH" },
            description: "Currency code (RMB and CNY map to CNH for BCA)",
          },
          {
            name: "offset_idr",
            in: "query",
            required: false,
            schema: { type: "number", minimum: -500, maximum: 500, example: -9 },
            description:
              "Optional IDR adjustment applied to e-Rate sell/buy to estimate app-specific rates.",
          },
        ],
        responses: {
          "200": {
            description: "Detailed rate tiers for currency",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    ok: { type: "boolean", example: true },
                    data: { $ref: "#/components/schemas/CurrencyDetail" },
                    meta: { $ref: "#/components/schemas/Meta" },
                  },
                },
              },
            },
          },
          "304": { description: "Not Modified" },
          "400": {
            description: "Invalid offset_idr parameter",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ErrorResponse" },
              },
            },
          },
          "404": {
            description: "Bank or currency not found",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ErrorResponse" },
              },
            },
          },
        },
      },
    },
    "/v1/rates/{bank}/{currency}/history": {
      get: {
        tags: ["Rates"],
        summary: "Get historical rate snapshots",
        description:
          "Returns recorded snapshots ordered ascending by recorded_at for charting.",
        parameters: [
          {
            name: "bank",
            in: "path",
            required: true,
            schema: { type: "string", example: "bca" },
          },
          {
            name: "currency",
            in: "path",
            required: true,
            schema: { type: "string", example: "CNH" },
          },
          {
            name: "type",
            in: "query",
            required: false,
            schema: { $ref: "#/components/schemas/RateType", default: "e_rate" },
          },
          {
            name: "range",
            in: "query",
            required: false,
            schema: {
              type: "string",
              enum: ["24h", "7d", "30d", "90d"],
              default: "24h",
            },
          },
          {
            name: "limit",
            in: "query",
            required: false,
            schema: {
              type: "integer",
              minimum: 1,
              maximum: 1000,
              default: 500,
            },
          },
        ],
        responses: {
          "200": {
            description: "Historical rate points",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    ok: { type: "boolean", example: true },
                    data: { $ref: "#/components/schemas/HistoryPayload" },
                    meta: { $ref: "#/components/schemas/Meta" },
                  },
                },
              },
            },
          },
          "400": {
            description: "Invalid query parameter",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ErrorResponse" },
              },
            },
          },
          "404": {
            description: "Bank not found",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ErrorResponse" },
              },
            },
          },
        },
      },
    },
    "/v1/convert": {
      get: {
        tags: ["Convert"],
        summary: "Convert between IDR and foreign currencies",
        description:
          "Supports IDR -> FX (uses sell + offset_idr), FX -> IDR (uses buy), and FX -> FX cross-rates via IDR.",
        parameters: [
          {
            name: "bank",
            in: "query",
            required: false,
            schema: { type: "string", default: "bca" },
          },
          {
            name: "from",
            in: "query",
            required: true,
            schema: { type: "string", example: "IDR" },
          },
          {
            name: "to",
            in: "query",
            required: true,
            schema: { type: "string", example: "CNH" },
          },
          {
            name: "amount",
            in: "query",
            required: true,
            schema: { type: "number", exclusiveMinimum: 0, example: 10000000 },
          },
          {
            name: "type",
            in: "query",
            required: false,
            schema: { $ref: "#/components/schemas/RateType", default: "e_rate" },
          },
          {
            name: "offset_idr",
            in: "query",
            required: false,
            schema: {
              type: "number",
              minimum: -500,
              maximum: 500,
              default: 0,
            },
          },
        ],
        responses: {
          "200": {
            description: "Conversion result",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    ok: { type: "boolean", example: true },
                    data: { $ref: "#/components/schemas/ConvertResult" },
                    meta: { $ref: "#/components/schemas/Meta" },
                  },
                },
              },
            },
          },
          "400": {
            description: "Invalid conversion parameters",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ErrorResponse" },
              },
            },
          },
          "404": {
            description: "Bank or currency rate not found",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ErrorResponse" },
              },
            },
          },
        },
      },
    },
  },
  components: {
    schemas: {
      RateType: {
        type: "string",
        enum: ["e_rate", "tt_counter", "bank_notes"],
      },
      Meta: {
        type: "object",
        properties: {
          source_updated_at: { type: ["string", "null"], format: "date-time" },
          fetched_at: { type: ["string", "null"], format: "date-time" },
          stale: { type: "boolean" },
          indicative: { type: "boolean", example: true },
          unofficial: { type: "boolean", example: true },
          disclaimer: { type: "string" },
        },
      },
      ErrorResponse: {
        type: "object",
        properties: {
          ok: { type: "boolean", example: false },
          error: {
            type: "object",
            properties: {
              code: { type: "string" },
              message: { type: "string" },
            },
          },
        },
      },
      BankHealth: {
        type: "object",
        properties: {
          health: { type: "string", example: "healthy" },
          stale: { type: "boolean" },
          last_ok_at: { type: ["string", "null"], format: "date-time" },
          last_source_updated_at: {
            type: ["string", "null"],
            format: "date-time",
          },
          age_seconds: { type: ["integer", "null"] },
          consecutive_failures: { type: "integer" },
          last_error: { type: ["string", "null"] },
        },
      },
      BankSummary: {
        type: "object",
        properties: {
          code: { type: "string", example: "bca" },
          name: { type: "string", example: "Bank Central Asia" },
          source_url: { type: "string", format: "uri" },
          health: { type: "string" },
          stale: { type: "boolean" },
          currencies: { type: "array", items: { type: "string" } },
          last_ok_at: { type: ["string", "null"], format: "date-time" },
          last_source_updated_at: {
            type: ["string", "null"],
            format: "date-time",
          },
        },
      },
      CurrentRate: {
        type: "object",
        properties: {
          bank_code: { type: "string", example: "bca" },
          currency: { type: "string", example: "CNH" },
          rate_type: { $ref: "#/components/schemas/RateType" },
          buy: { type: ["number", "null"] },
          sell: { type: ["number", "null"] },
          source_updated_at: { type: ["string", "null"], format: "date-time" },
          fetched_at: { type: "string", format: "date-time" },
        },
      },
      RateTier: {
        type: "object",
        properties: {
          buy: { type: ["number", "null"] },
          sell: { type: ["number", "null"] },
          spread: { type: ["number", "null"] },
        },
      },
      CurrencyDetail: {
        type: "object",
        properties: {
          bank: { type: "string", example: "bca" },
          currency: { type: "string", example: "CNH" },
          requested_currency: { type: "string", example: "RMB" },
          aliased: { type: "boolean" },
          rates: {
            type: "object",
            properties: {
              e_rate: { $ref: "#/components/schemas/RateTier" },
              tt_counter: { $ref: "#/components/schemas/RateTier" },
              bank_notes: { $ref: "#/components/schemas/RateTier" },
            },
          },
          estimated_with_offset: {
            type: "object",
            nullable: true,
            properties: {
              offset_idr: { type: "number" },
              e_rate_sell: { type: ["number", "null"] },
              e_rate_buy: { type: ["number", "null"] },
            },
          },
        },
      },
      HistoryPoint: {
        type: "object",
        properties: {
          buy: { type: ["number", "null"] },
          sell: { type: ["number", "null"] },
          source_updated_at: { type: ["string", "null"], format: "date-time" },
          recorded_at: { type: "string", format: "date-time" },
        },
      },
      HistoryPayload: {
        type: "object",
        properties: {
          bank: { type: "string", example: "bca" },
          currency: { type: "string", example: "CNH" },
          requested_currency: { type: "string", example: "CNH" },
          rate_type: { $ref: "#/components/schemas/RateType" },
          range: { type: "string", enum: ["24h", "7d", "30d", "90d"] },
          points: {
            type: "array",
            items: { $ref: "#/components/schemas/HistoryPoint" },
          },
        },
      },
      ConvertResult: {
        type: "object",
        properties: {
          bank: { type: "string", example: "bca" },
          from: { type: "string", example: "IDR" },
          to: { type: "string", example: "CNH" },
          requested_from: { type: "string", example: "IDR" },
          requested_to: { type: "string", example: "CNH" },
          amount: { type: "number", example: 10000000 },
          rate_type: { $ref: "#/components/schemas/RateType" },
          rate_used: { type: "number" },
          offset_idr: { type: "number", example: 0 },
          result: { type: "number" },
        },
      },
    },
  },
} as const;
