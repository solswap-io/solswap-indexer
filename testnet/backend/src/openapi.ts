import { networks } from './solanaIdentity'

const spotRoute = { type: 'string', enum: ['batch', 'dlmm', 'rfq', 'stableswap'] }
const moduleStatus = { type: 'string', enum: ['configured', 'unconfigured'] }

const addressParameter = (name: string) => ({ name, in: 'path', required: true, schema: { type: 'string' } })
const historyParameters = [
  { name: 'before', in: 'query', required: false, schema: { type: 'string' } },
  { name: 'limit', in: 'query', required: false, schema: { type: 'integer', minimum: 1, maximum: 250 } },
]
const jsonResponse = (description: string, schema?: string) => ({
  description,
  ...(schema ? { content: { 'application/json': { schema: { $ref: `#/components/schemas/${schema}` } } } } : {}),
})

export const openApiFor = (identity: (typeof networks)[keyof typeof networks]) => ({
  openapi: '3.0.3',
  info: {
    title: 'Solswap Indexer API',
    version: '0.3.0',
    description: 'Read-only Solana wallet and Solswap analytics indexer API.',
  },
  components: {
    schemas: {
      HealthResponse: {
        type: 'object',
        required: ['ok', 'serviceId', 'ecosystem', 'chainId', 'network', 'genesisHash', 'latestSlot', 'syncedAt', 'capabilities'],
        properties: {
          ok: { type: 'boolean', enum: [true] },
          serviceId: { type: 'string', enum: [identity.serviceId] },
          ecosystem: { type: 'string', enum: ['solana'] },
          chainId: { type: 'string', enum: [identity.chainId] },
          network: { type: 'string', enum: [identity.network] },
          genesisHash: { type: 'string', enum: [identity.genesisHash] },
          latestSlot: { type: 'integer', minimum: 1 },
          syncedAt: { type: 'integer' },
          capabilities: { $ref: '#/components/schemas/Capabilities' },
        },
      },
      Capabilities: {
        type: 'object',
        description: 'What this deployment is configured to index.',
        required: ['enabledRoutes', 'routePrograms', 'modulePrograms', 'features', 'quoteMint', 'limits', 'runtime'],
        properties: {
          enabledRoutes: { type: 'array', items: spotRoute },
          routePrograms: { type: 'object', additionalProperties: { type: 'string', nullable: true } },
          modulePrograms: { type: 'object', additionalProperties: { type: 'string', nullable: true } },
          features: { type: 'object', additionalProperties: { type: 'boolean' } },
          quoteMint: { type: 'string', nullable: true, description: 'The XOR mint, in which every market is quoted.' },
          limits: { type: 'object', additionalProperties: { type: 'integer' } },
          runtime: { type: 'object', additionalProperties: { type: 'integer' } },
        },
      },
      ModuleSummary: {
        type: 'object',
        required: ['status', 'total', 'items', 'notices'],
        properties: {
          status: moduleStatus,
          total: { type: 'integer' },
          items: { type: 'array', description: 'Open positions first.', items: { type: 'object' } },
          notices: { type: 'array', items: { type: 'string' } },
        },
      },
      PortfolioResponse: {
        type: 'object',
        required: ['wallet', 'syncedAt', 'totals', 'spot', 'farms', 'perps', 'options', 'primitives', 'cover', 'launchpad', 'risk'],
        properties: {
          wallet: { type: 'string' },
          syncedAt: { type: 'integer' },
          totals: { type: 'object', additionalProperties: { type: 'integer' } },
          spot: {
            type: 'object',
            required: ['positions', 'pendingIntents', 'recentSwaps'],
            properties: {
              positions: { type: 'array', items: { type: 'object' } },
              pendingIntents: { type: 'array', items: { type: 'object' } },
              recentSwaps: { type: 'array', description: 'Completed swaps only.', items: { type: 'object' } },
            },
          },
          farms: { $ref: '#/components/schemas/ModuleSummary' },
          perps: { $ref: '#/components/schemas/ModuleSummary' },
          options: { $ref: '#/components/schemas/ModuleSummary' },
          primitives: { $ref: '#/components/schemas/ModuleSummary' },
          cover: { $ref: '#/components/schemas/ModuleSummary' },
          launchpad: { $ref: '#/components/schemas/ModuleSummary' },
          risk: { type: 'object', description: 'Totals over the modules. Integer strings are raw units.' },
        },
      },
      PrimitiveHistoryResponse: {
        type: 'object',
        required: ['status', 'wallet', 'marketAddress', 'syncedAt', 'scanLimit', 'before', 'nextBefore', 'hasMore', 'total', 'activities', 'notices'],
        properties: {
          status: moduleStatus,
          wallet: { type: 'string', nullable: true },
          marketAddress: { type: 'string', nullable: true },
          syncedAt: { type: 'integer' },
          scanLimit: { type: 'integer' },
          before: { type: 'string', nullable: true },
          nextBefore: { type: 'string', nullable: true, description: 'Pass as before to read the next page.' },
          hasMore: { type: 'boolean' },
          total: { type: 'integer' },
          activities: { type: 'array', items: { type: 'object' } },
          notices: { type: 'array', items: { type: 'string' } },
        },
      },
      ServiceInfoResponse: {
        type: 'object',
        required: [
          'schemaVersion',
          'serviceId',
          'serviceName',
          'ecosystem',
          'chainId',
          'network',
          'publicBaseUrl',
          'readOnly',
          'capabilities',
          'endpoints',
        ],
        properties: {
          schemaVersion: { type: 'integer', enum: [1] },
          serviceId: { type: 'string', enum: [identity.serviceId] },
          serviceName: { type: 'string' },
          ecosystem: { type: 'string', enum: ['solana'] },
          chainId: { type: 'string', enum: [identity.chainId] },
          network: { type: 'string', enum: [identity.network] },
          publicBaseUrl: { type: 'string', format: 'uri' },
          readOnly: { type: 'boolean', enum: [true] },
          capabilities: { type: 'array', items: { type: 'string' } },
          endpoints: { type: 'object', additionalProperties: { type: 'string' } },
        },
      },
      TokenTransferFee: {
        type: 'object',
        required: ['epoch', 'maximumFee', 'transferFeeBasisPoints'],
        properties: {
          epoch: { type: 'string', nullable: true },
          maximumFee: { type: 'string', nullable: true },
          transferFeeBasisPoints: { type: 'integer', nullable: true, minimum: 0 },
        },
      },
      TokenTransferFeeConfig: {
        type: 'object',
        required: [
          'transferFeeConfigAuthority',
          'withdrawWithheldAuthority',
          'withheldAmount',
          'olderTransferFee',
          'newerTransferFee',
        ],
        properties: {
          transferFeeConfigAuthority: { type: 'string', nullable: true },
          withdrawWithheldAuthority: { type: 'string', nullable: true },
          withheldAmount: { type: 'string', nullable: true },
          olderTransferFee: { allOf: [{ $ref: '#/components/schemas/TokenTransferFee' }], nullable: true },
          newerTransferFee: { allOf: [{ $ref: '#/components/schemas/TokenTransferFee' }], nullable: true },
        },
      },
      TokenTransferHook: {
        type: 'object',
        required: ['authority', 'programId', 'extraAccountMetasAddress'],
        properties: {
          authority: { type: 'string', nullable: true },
          programId: { type: 'string', nullable: true },
          extraAccountMetasAddress: { type: 'string', nullable: true },
        },
      },
      TokenMetadataResponse: {
        type: 'object',
        required: [
          'mint',
          'exists',
          'program',
          'programId',
          'extensions',
          'transferFeeConfig',
          'transferHook',
          'decimals',
          'supply',
          'uiSupplyString',
          'mintAuthority',
          'freezeAuthority',
          'isInitialized',
          'name',
          'symbol',
          'uri',
          'syncedAt',
        ],
        properties: {
          mint: { type: 'string' },
          exists: { type: 'boolean' },
          program: { type: 'string', enum: ['spl-token', 'token-2022', 'unknown'] },
          programId: { type: 'string', nullable: true },
          extensions: { type: 'array', items: { type: 'string' } },
          transferFeeConfig: { allOf: [{ $ref: '#/components/schemas/TokenTransferFeeConfig' }], nullable: true },
          transferHook: { allOf: [{ $ref: '#/components/schemas/TokenTransferHook' }], nullable: true },
          decimals: { type: 'integer', nullable: true, minimum: 0 },
          supply: { type: 'string', nullable: true },
          uiSupplyString: { type: 'string', nullable: true },
          mintAuthority: { type: 'string', nullable: true },
          freezeAuthority: { type: 'string', nullable: true },
          isInitialized: { type: 'boolean', nullable: true },
          name: { type: 'string', nullable: true },
          symbol: { type: 'string', nullable: true },
          uri: { type: 'string', nullable: true },
          syncedAt: { type: 'integer' },
        },
      },
    },
  },
  paths: {
    '/api/indexer/v1/health': {
      get: {
        summary: 'Health check',
        responses: {
          '200': {
            description: 'Service health',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/HealthResponse' },
              },
            },
          },
        },
      },
    },
    '/api/indexer/v1/service-info': {
      get: {
        summary: 'Wallet-facing service metadata',
        responses: {
          '200': {
            description: 'Service metadata response',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ServiceInfoResponse' },
              },
            },
          },
        },
      },
    },
    '/api/indexer/v1/accounts/{wallet}/balances': {
      get: {
        summary: 'Test SOL and associated accounts for the mints in service-info.walletCoverage',
        parameters: [{ name: 'wallet', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          '200': { description: 'Wallet balances' },
          '400': { description: 'Invalid wallet address' },
        },
      },
    },
    '/api/indexer/v1/accounts/{wallet}/assets': {
      get: {
        summary: 'Test SOL and associated assets for the mints in service-info.walletCoverage',
        parameters: [{ name: 'wallet', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          '200': { description: 'Wallet assets' },
          '400': { description: 'Invalid wallet address' },
        },
      },
    },
    '/api/indexer/v1/accounts/{wallet}/state': {
      get: {
        summary: 'Wallet account state',
        parameters: [{ name: 'wallet', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          '200': { description: 'Wallet account state' },
          '400': { description: 'Invalid wallet address' },
        },
      },
    },
    '/api/indexer/v1/accounts/{wallet}/txs': {
      get: {
        summary: 'Paged wallet transaction history',
        parameters: [
          { name: 'wallet', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'before', in: 'query', required: false, schema: { type: 'string' } },
          { name: 'limit', in: 'query', required: false, schema: { type: 'integer', minimum: 1, maximum: 250 } },
        ],
        responses: {
          '200': { description: 'Wallet transactions' },
          '400': { description: 'Invalid wallet address or query' },
        },
      },
    },
    '/api/indexer/v1/tokens/{mint}/metadata': {
      get: {
        summary: 'Mint metadata and supply',
        parameters: [{ name: 'mint', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          '200': {
            description: 'Token metadata',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/TokenMetadataResponse' },
              },
            },
          },
          '400': { description: 'Invalid mint address' },
        },
      },
    },
    '/api/indexer/v1/tokens/metadata': {
      post: {
        summary: 'Batch mint metadata and supply',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['mints'],
                properties: {
                  mints: { type: 'array', minItems: 1, maxItems: 100, items: { type: 'string' } },
                },
              },
            },
          },
        },
        responses: {
          '200': {
            description: 'Token metadata batch',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['total', 'syncedAt', 'tokens'],
                  properties: {
                    total: { type: 'integer' },
                    syncedAt: { type: 'integer' },
                    tokens: {
                      type: 'array',
                      items: { $ref: '#/components/schemas/TokenMetadataResponse' },
                    },
                  },
                },
              },
            },
          },
          '400': { description: 'Invalid mint list' },
        },
      },
    },
    '/api/indexer/v1/accounts/{wallet}/swaps': {
      get: {
        summary: 'Wallet Solswap route history',
        parameters: [{ name: 'wallet', in: 'path', required: true, schema: { type: 'string' } }],
        responses: { '200': { description: 'Wallet swaps' } },
      },
    },
    '/api/indexer/v1/accounts/{wallet}/spot-positions': {
      get: {
        summary: 'Wallet spot position summary',
        parameters: [{ name: 'wallet', in: 'path', required: true, schema: { type: 'string' } }],
        responses: { '200': { description: 'Spot positions' } },
      },
    },
    '/api/indexer/v1/accounts/{wallet}/pending-intents': {
      get: {
        summary: 'Pending batch intents',
        parameters: [
          { name: 'wallet', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'marketAddress', in: 'query', required: false, schema: { type: 'string' } },
        ],
        responses: { '200': { description: 'Pending intents' } },
      },
    },
    '/api/indexer/v1/markets/{marketAddress}/liquidity': {
      get: {
        summary: 'Finalized listed pool liquidity changes and current state for positions seen on this page',
        parameters: [addressParameter('marketAddress'), historyParameters[0]],
        responses: {
          '200': { description: 'Open, add, remove, close, claimFees, claimRewards and fundRewards events, newest first. baseRaw and quoteRaw are actual base and XOR transfers. Rewards are always denominated in SS. fundRewards has a null position. Positions include feeBaseRaw, feeQuoteRaw and rewardSsRaw from posted bin growth, or null if unavailable. pool.binValueQuoteRaw is the sum of bin values at their individual prices in atomic XOR. Pass nextBefore as before for older records.' },
          '400': { description: 'Invalid address or signature cursor' },
          '503': { description: 'Incomplete transaction history' },
        },
      },
    },

    '/api/indexer/v1/accounts/{wallet}/liquidity': {
      get: {
        summary: 'Finalized SS/XOR wallet liquidity changes and current state for positions seen on this page',
        parameters: [addressParameter('wallet'), historyParameters[0]],
        responses: {
          '200': { description: 'Open, add, remove, close, claimFees, claimRewards and fundRewards events, newest first. baseRaw and quoteRaw are actual base and XOR transfers. Rewards are always denominated in SS. fundRewards has a null position. Positions include feeBaseRaw, feeQuoteRaw and rewardSsRaw from posted bin growth, or null if unavailable. pool.binValueQuoteRaw is the sum of bin values at their individual prices in atomic XOR. Pass nextBefore as before for older records.' },
          '400': { description: 'Invalid address or signature cursor' },
          '503': { description: 'Incomplete transaction history' },
        },
      },
    },
    '/api/indexer/v1/markets/{marketAddress}/trades': {
      get: {
        summary: 'All finalized swaps since creation of the requested testnet pool',
        description: 'Finalized fills in descending execution order. Each fill includes its signature, slot, timestamp in seconds, base quantity, volume in XOR and price per base token in XOR. For DLMM swaps side is buy when the trader pays XOR and sell when they pay the base token. Batch clears have no individual side. See service-info for pool addresses. Archived pools include batch clears and are fixed at syncedAt. Live pools report stale on delayed refreshes.',
        parameters: [addressParameter('marketAddress')],
        responses: {
          '200': {description:'Verified history from pool creation through the indexed head'},
          '202': {description:'Backfill in progress. Retry after one second.'},
          '400': {description:'Invalid market address'},
          '404': {description:'Unsupported market'},
          '503': {description:'Index unavailable or history incomplete'},
        },
      },
    },
    '/api/indexer/v1/markets/{marketAddress}/swaps': {
      get: {
        summary: 'Finalized DLMM swaps for the requested pool, newest first',
        description: 'Reads a page of 10 pool transactions. Follow nextBefore for older pages, including when the current one contains no trades. payRaw and receiveRaw are integer strings in billionths of a token.',
        parameters: [
          { name:'marketAddress', in:'path', required:true, schema:{type:'string'} },
          { name:'before', in:'query', required:false, schema:{type:'string'} },
        ],
        responses: {
          '200': {description:'Swaps with wallet, signature, slot, instruction, mints and paid and received amounts'},
          '400': {description:'Invalid address or cursor'},
          '404': {description:'Unsupported market'},
          '503': {description:'Incomplete trade history'},
        },
      },
    },
    '/api/indexer/v1/markets/{marketAddress}/candles': {
      get: {
        summary: 'Market candles',
        parameters: [
          { name: 'marketAddress', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'interval', in: 'query', required: false, schema: { type: 'string' } },
          { name: 'limit', in: 'query', required: false, schema: { type: 'integer' } },
        ],
        responses: { '200': { description: 'Market candles' } },
      },
    },
    '/api/indexer/v1/markets/{marketAddress}/overview': {
      get: {
        summary: 'Market overview',
        parameters: [{ name: 'marketAddress', in: 'path', required: true, schema: { type: 'string' } }],
        responses: { '200': { description: 'Market overview' } },
      },
    },
    '/api/indexer/v1/accounts/{wallet}/portfolio': {
      get: {
        summary: 'Everything a wallet holds in Solswap',
        parameters: [addressParameter('wallet')],
        responses: { '200': jsonResponse('Wallet portfolio', 'PortfolioResponse'), '400': jsonResponse('Invalid wallet address') },
      },
    },
    '/api/indexer/v1/accounts/{wallet}/primitives': {
      get: {
        summary: 'Wallet positions in primitive markets',
        parameters: [addressParameter('wallet')],
        responses: { '200': jsonResponse('Primitive positions'), '400': jsonResponse('Invalid wallet address') },
      },
    },
    '/api/indexer/v1/accounts/{wallet}/primitives/history': {
      get: {
        summary: 'Paged primitive activity of a wallet',
        parameters: [
          addressParameter('wallet'),
          ...historyParameters,
          { name: 'market', in: 'query', required: false, schema: { type: 'string' } },
        ],
        responses: {
          '200': jsonResponse('Primitive activity, newest first', 'PrimitiveHistoryResponse'),
          '400': jsonResponse('Invalid wallet address or query'),
        },
      },
    },
    '/api/indexer/v1/primitives/markets': {
      get: { summary: 'All primitive markets', responses: { '200': jsonResponse('Primitive markets') } },
    },
    '/api/indexer/v1/primitives/markets/{marketAddress}/overview': {
      get: {
        summary: 'Price and open interest of a primitive market',
        parameters: [addressParameter('marketAddress')],
        responses: {
          '200': jsonResponse('Primitive market overview, or a null overview for another account'),
          '400': jsonResponse('Invalid market address'),
        },
      },
    },
    '/api/indexer/v1/primitives/markets/{marketAddress}/history': {
      get: {
        summary: 'Paged activity in a primitive market',
        parameters: [addressParameter('marketAddress'), ...historyParameters],
        responses: {
          '200': jsonResponse('Primitive activity, newest first', 'PrimitiveHistoryResponse'),
          '400': jsonResponse('Invalid market address or query'),
        },
      },
    },
  },
})

export const openApiSpec = openApiFor(networks.mainnet)
