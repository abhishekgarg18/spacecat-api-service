/*
 * Copyright 2026 Adobe. All rights reserved.
 * This file is licensed to you under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License. You may obtain a copy
 * of the License at http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software distributed under
 * the License is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR REPRESENTATIONS
 * OF ANY KIND, either express or implied. See the License for the specific language
 * governing permissions and limitations under the License.
 */

// Normalized AI Rankings service outputs for the OpenAPI contract test, taken from a
// live capture (brand, product and prompt text anonymized; rows trimmed). The column
// metadata is the real normalized output, so schema drift in `columns` is caught. The
// dashboard reuses the table samples, with Query Fan-Outs failed to cover `partial`.
const kpis = {
  window: {
    current: {
      startDate: '2026-10-13',
      endDate: '2026-11-11',
    },
    comparison: {
      startDate: '2026-09-13',
      endDate: '2026-10-12',
    },
  },
  sections: [
    {
      id: 'shareOfVoice',
      title: 'Share of Voice',
      description: "Measures how visible your brand is across LLM responses, on average, during the selected period, compared to the previous period. Calculated using the number of brand mentions, your brand's position within each LLM response, and the search volume of the topic (search volume weighting applies only to ChatGPT).",
      window: {
        current: {
          startDate: '2026-10-13',
          endDate: '2026-11-11',
        },
        comparison: {
          startDate: '2026-09-13',
          endDate: '2026-10-12',
        },
      },
      appliedFilters: {
        brands: [
          'Example Brand',
        ],
        models: [
          'search-gpt',
        ],
        tags: [],
        products: [],
      },
      ignoredFilters: [],
      metrics: [
        {
          key: 'shareOfVoice',
          label: 'Share of Voice',
          current: 0.24142724425651155,
          comparison: 0.24158716855664777,
          delta: -0.00015992430013622716,
          format: {
            type: 'percent',
            decimals: 0,
          },
          inverseTrend: false,
          comparisonLabel: 'Prev. Period',
          comparisonVisible: false,
        },
      ],
    },
    {
      id: 'brandVisibility',
      title: 'Brand Visibility',
      description: 'Shows how frequently each brand is mentioned across all analyzed prompts, on average, during the selected period compared to the previous period. It represents the percentage of prompts where the brand appears in responses.',
      window: {
        current: {
          startDate: '2026-10-13',
          endDate: '2026-11-11',
        },
        comparison: {
          startDate: '2026-09-13',
          endDate: '2026-10-12',
        },
      },
      appliedFilters: {
        brands: [
          'Example Brand',
        ],
        models: [
          'search-gpt',
        ],
        tags: [],
        products: [],
      },
      ignoredFilters: [],
      metrics: [
        {
          key: 'brandVisibility',
          label: 'Brand Visibility',
          current: 0.3854014598540146,
          comparison: 0.3643364761176704,
          delta: 0.02106498373634419,
          format: {
            type: 'percent',
            decimals: 0,
          },
          inverseTrend: false,
          comparisonLabel: 'Prev. Period',
          comparisonVisible: false,
        },
      ],
    },
    {
      id: 'mentions',
      title: 'Mentions',
      description: 'Total number of responses that mention the brand, and total number of responses, over the selected period compared to the previous period.',
      window: {
        current: {
          startDate: '2026-10-13',
          endDate: '2026-11-11',
        },
        comparison: {
          startDate: '2026-09-13',
          endDate: '2026-10-12',
        },
      },
      appliedFilters: {
        brands: [
          'Example Brand',
        ],
        models: [
          'search-gpt',
        ],
        tags: [],
        products: [],
      },
      ignoredFilters: [],
      metrics: [
        {
          key: 'mentions',
          label: 'Mentions',
          current: 14784,
          comparison: 12868,
          delta: 1916,
          format: {
            type: 'number',
            decimals: 0,
          },
          inverseTrend: false,
          comparisonLabel: '',
          comparisonVisible: false,
        },
        {
          key: 'totalResponses',
          label: 'Total Responses',
          current: 38360,
          comparison: 35319,
          delta: 3041,
          format: {
            type: 'number',
            decimals: 0,
          },
          inverseTrend: false,
          comparisonLabel: '',
          comparisonVisible: false,
          appliedFilters: {
            models: [
              'search-gpt',
            ],
            tags: [],
          },
          ignoredFilters: [
            'brands',
          ],
        },
      ],
    },
    {
      id: 'avgPosition',
      title: 'Avg. Position',
      description: 'Average best position in responses during the selected period compared to the previous period.',
      window: {
        current: {
          startDate: '2026-10-13',
          endDate: '2026-11-11',
        },
        comparison: {
          startDate: '2026-09-13',
          endDate: '2026-10-12',
        },
      },
      appliedFilters: {
        brands: [
          'Example Brand',
        ],
        models: [
          'search-gpt',
        ],
        tags: [],
        products: [],
      },
      ignoredFilters: [],
      metrics: [
        {
          key: 'avgPosition',
          label: 'Avg. Position',
          current: 1.5617867601067141,
          comparison: 1.6105031505437106,
          delta: -0.04871639043699649,
          format: {
            type: 'number',
            decimals: 1,
          },
          inverseTrend: true,
          comparisonLabel: 'Start Count',
          comparisonVisible: true,
        },
      ],
    },
  ],
};

const historicalTrend = {
  id: 'historicalTrend',
  title: 'Historical Trend',
  description: "Historical trend of the brand's performance over the selected period, compared to the previous period.",
  window: {
    current: {
      startDate: '2026-10-13',
      endDate: '2026-11-11',
    },
    comparison: {
      startDate: '2026-09-13',
      endDate: '2026-10-12',
    },
  },
  appliedFilters: {
    brands: [
      'Example Brand',
    ],
    models: [
      'search-gpt',
    ],
    tags: [],
    products: [],
  },
  ignoredFilters: [],
  granularity: 'day',
  metrics: [
    {
      key: 'shareOfVoice',
      label: 'Share of Voice',
      format: {
        type: 'percent',
        decimals: 1,
      },
      reversedAxis: false,
      default: true,
    },
    {
      key: 'visibility',
      label: 'Visibility',
      format: {
        type: 'percent',
        decimals: 1,
      },
      reversedAxis: false,
      default: false,
    },
    {
      key: 'mentions',
      label: 'Mentions',
      format: {
        type: 'number',
        decimals: 0,
      },
      reversedAxis: false,
      default: false,
    },
    {
      key: 'avgPosition',
      label: 'Avg. Position',
      format: {
        type: 'number',
        decimals: 1,
      },
      reversedAxis: true,
      default: false,
    },
  ],
  legend: {
    itemColumnName: 'Brand',
    initialEnabledItemsCount: 7,
  },
  series: [
    {
      brand: 'Example Brand',
      period: 'current',
      color: '',
      points: [
        {
          date: '2026-10-13',
          shareOfVoice: 0.2524175482513446,
          visibility: 0.3902040816326531,
          mentions: 478,
          avgPosition: 1.5815899581589965,
        },
      ],
    },
    {
      brand: 'Example Brand',
      period: 'previous',
      color: '',
      points: [
        {
          date: '2026-09-13',
          shareOfVoice: 0.2556963227465657,
          visibility: 0.378839590443686,
          mentions: 444,
          avgPosition: 1.5923423423423437,
        },
      ],
    },
  ],
  notes: [
    {
      date: '2026-07-01',
      title: 'Project created',
      description: 'Data points before this date come from the AI Visibility database, backfilled when the project was created. AI Visibility data is monthly, so expect 2-3 earlier points rather than a continuous line.',
      externalLink: null,
      icon: 'Semrush',
    },
  ],
};

const promptRankings = {
  id: 'promptRankings',
  title: 'Prompt Rankings',
  description: 'Aggregated prompt-level performance for the selected period.',
  window: {
    current: {
      startDate: '2026-10-13',
      endDate: '2026-11-11',
    },
    comparison: {
      startDate: '2026-09-13',
      endDate: '2026-10-12',
    },
  },
  appliedFilters: {
    brands: [
      'Example Brand',
    ],
    models: [
      'search-gpt',
    ],
    tags: [],
  },
  ignoredFilters: [],
  columns: [
    {
      key: 'prompt',
      label: 'Prompt',
      description: 'Click to see details',
      format: {
        type: 'link',
      },
      visible: true,
      sortable: true,
      placeholder: null,
    },
    {
      key: 'model',
      label: 'Model',
      description: '',
      format: {
        type: 'label',
      },
      visible: true,
      sortable: true,
      placeholder: 'n/a',
    },
    {
      key: 'topicIntent',
      label: 'Topic intent',
      description: 'Primary intent of the topic, reflects the purpose behind user query',
      format: {
        type: 'label',
      },
      visible: true,
      sortable: true,
      placeholder: null,
    },
    {
      key: 'daysWithMention',
      label: 'Days with mention',
      description: 'Amount of days when the brand was mentioned',
      format: {
        type: 'number',
        decimals: 0,
      },
      visible: true,
      sortable: true,
      placeholder: '-',
      subColumns: [
        {
          key: 'daysWithMention',
          role: 'current',
          label: 'October 13 – November 11, 2026',
          format: {
            type: 'number',
            decimals: 0,
          },
          visible: true,
          sortable: true,
        },
        {
          key: 'daysWithMentionComparison',
          role: 'comparison',
          label: 'September 13 – October 12, 2026',
          format: {
            type: 'number',
            decimals: 0,
          },
          visible: true,
          sortable: true,
        },
      ],
    },
    {
      key: 'responses',
      label: 'Responses',
      description: 'Total amount of responses we collected for this prompt',
      format: {
        type: 'number',
        decimals: 0,
      },
      visible: false,
      sortable: true,
      placeholder: '-',
      subColumns: [
        {
          key: 'responses',
          role: 'current',
          label: 'October 13 – November 11, 2026',
          format: {
            type: 'number',
            decimals: 0,
          },
          visible: true,
          sortable: true,
        },
        {
          key: 'responsesComparison',
          role: 'comparison',
          label: 'September 13 – October 12, 2026',
          format: {
            type: 'number',
            decimals: 0,
          },
          visible: true,
          sortable: true,
        },
      ],
    },
    {
      key: 'visibility',
      label: 'Visibility',
      description: 'Frequency with which the brand ranked for this prompt during the selected period',
      format: {
        type: 'number',
        decimals: 0,
      },
      visible: false,
      sortable: true,
      placeholder: '-',
      subColumns: [
        {
          key: 'visibility',
          role: 'current',
          label: 'October 13 – November 11, 2026',
          format: {
            type: 'number',
            decimals: 0,
          },
          visible: true,
          sortable: true,
        },
        {
          key: 'visibilityComparison',
          role: 'comparison',
          label: 'September 13 – October 12, 2026',
          format: {
            type: 'number',
            decimals: 0,
          },
          visible: true,
          sortable: true,
        },
      ],
    },
    {
      key: 'avgPosition',
      label: 'Avg. Position',
      description: 'Average best position during selected period',
      format: {
        type: 'number',
        decimals: 1,
      },
      visible: true,
      sortable: true,
      placeholder: '-',
      subColumns: [
        {
          key: 'avgPosition',
          role: 'current',
          label: 'October 13 – November 11, 2026',
          format: {
            type: 'number',
            decimals: 1,
          },
          visible: true,
          sortable: true,
        },
        {
          key: 'avgPositionComparison',
          role: 'comparison',
          label: 'September 13 – October 12, 2026',
          format: {
            type: 'number',
            decimals: 1,
          },
          visible: true,
          sortable: true,
        },
        {
          key: 'avgPositionDelta',
          role: 'delta',
          label: 'Delta',
          format: {
            type: 'number',
            decimals: 1,
          },
          visible: false,
          sortable: true,
        },
      ],
    },
    {
      key: 'topic',
      label: 'Topic',
      description: 'Topic to which the prompt belongs',
      format: {
        type: 'text',
      },
      visible: false,
      sortable: true,
      placeholder: '-',
    },
    {
      key: 'topicVolume',
      label: 'Topic Volume',
      description: 'Total Search Volume for the corresponding Topic',
      format: {
        type: 'number',
        decimals: 0,
      },
      visible: true,
      sortable: true,
      placeholder: '-',
    },
    {
      key: 'topProduct',
      label: 'Top Product',
      description: 'Product that was most often mentioned first for the selected brand',
      format: {
        type: 'text',
      },
      visible: false,
      sortable: true,
      placeholder: '-',
    },
    {
      key: 'tags',
      label: 'Tags',
      description: '',
      format: {
        type: 'tags',
      },
      visible: false,
      sortable: true,
      placeholder: '-',
    },
  ],
  defaultSort: null,
  sort: null,
  pageSizes: [
    20,
    50,
    100,
  ],
  defaultPageSize: 10,
  maxResults: 1000,
  rows: [
    {
      prompt: 'Which Example Brand ottoman suits a small hallway?',
      model: 'Chat GPT',
      topicIntent: 'commercial',
      daysWithMention: 30,
      daysWithMentionComparison: 30,
      responses: 30,
      responsesComparison: 30,
      visibility: 100,
      visibilityComparison: 100,
      avgPosition: 1,
      avgPositionComparison: 1.0333333333333334,
      avgPositionDelta: -0.03333333333333344,
      topic: 'Ottomans',
      topicVolume: 5658,
      topProduct: 'Example Ottoman',
      tags: [
        {
          path: '$abv_tags$intent',
          family: 'intent',
          value: 'intent',
        },
        {
          path: '$abv_tags$intent__Informational',
          family: 'intent',
          value: 'Informational',
        },
      ],
    },
  ],
  page: {
    limit: 10,
    offset: 0,
    hasMore: true,
    nextOffset: 3,
  },
};

const tagsOverview = {
  id: 'tagsOverview',
  title: 'Tags Overview',
  description: 'All Tags with at least one response over the selected period.',
  window: {
    current: {
      startDate: '2026-10-13',
      endDate: '2026-11-11',
    },
    comparison: {
      startDate: '2026-09-13',
      endDate: '2026-10-12',
    },
  },
  appliedFilters: {
    brands: [
      'Example Brand',
    ],
    models: [
      'search-gpt',
    ],
    tags: [],
  },
  ignoredFilters: [],
  columns: [
    {
      key: 'tag',
      label: 'Tag',
      description: '',
      format: {
        type: 'hierarchy',
      },
      visible: true,
      sortable: true,
      placeholder: null,
    },
    {
      key: 'mentions',
      label: 'Mentions',
      description: 'Total responses with mentions over the selected period',
      format: {
        type: 'number',
        decimals: null,
      },
      visible: true,
      sortable: true,
      placeholder: '-',
      subColumns: [
        {
          key: 'mentions',
          role: 'current',
          label: 'October 13 – November 11, 2026',
          format: {
            type: 'number',
            decimals: null,
          },
          visible: true,
          sortable: true,
        },
        {
          key: 'mentionsComparison',
          role: 'comparison',
          label: 'September 13 – October 12, 2026',
          format: {
            type: 'number',
            decimals: null,
          },
          visible: true,
          sortable: true,
        },
        {
          key: 'mentionsDelta',
          role: 'delta',
          label: 'Delta',
          format: {
            type: 'number',
            decimals: null,
          },
          visible: true,
          sortable: true,
        },
      ],
    },
    {
      key: 'shareOfVoice',
      label: 'Share of Voice',
      description: 'Average daily brand SoV',
      format: {
        type: 'percent',
        decimals: 1,
      },
      visible: true,
      sortable: true,
      placeholder: '-',
      subColumns: [
        {
          key: 'shareOfVoice',
          role: 'current',
          label: 'October 13 – November 11, 2026',
          format: {
            type: 'percent',
            decimals: 1,
          },
          visible: true,
          sortable: true,
        },
        {
          key: 'shareOfVoiceComparison',
          role: 'comparison',
          label: 'September 13 – October 12, 2026',
          format: {
            type: 'percent',
            decimals: 1,
          },
          visible: true,
          sortable: true,
        },
        {
          key: 'shareOfVoiceDelta',
          role: 'delta',
          label: 'Delta',
          format: {
            type: 'percent',
            decimals: 1,
          },
          visible: false,
          sortable: true,
        },
      ],
    },
    {
      key: 'prompts',
      label: 'Prompts',
      description: 'Total Prompts with responses',
      format: {
        type: 'number',
        decimals: null,
      },
      visible: false,
      sortable: true,
      placeholder: '-',
      subColumns: [
        {
          key: 'prompts',
          role: 'current',
          label: 'October 13 – November 11, 2026',
          format: {
            type: 'number',
            decimals: null,
          },
          visible: true,
          sortable: true,
        },
        {
          key: 'promptsComparison',
          role: 'comparison',
          label: 'September 13 – October 12, 2026',
          format: {
            type: 'number',
            decimals: null,
          },
          visible: true,
          sortable: true,
        },
        {
          key: 'promptsDelta',
          role: 'delta',
          label: 'Delta',
          format: {
            type: 'number',
            decimals: null,
          },
          visible: false,
          sortable: true,
        },
      ],
    },
    {
      key: 'visibility',
      label: 'Visibility',
      description: 'Average daily brand Visibility',
      format: {
        type: 'percent',
        decimals: 1,
      },
      visible: false,
      sortable: true,
      placeholder: '-',
      subColumns: [
        {
          key: 'visibility',
          role: 'current',
          label: 'October 13 – November 11, 2026',
          format: {
            type: 'percent',
            decimals: 1,
          },
          visible: true,
          sortable: true,
        },
        {
          key: 'visibilityComparison',
          role: 'comparison',
          label: 'September 13 – October 12, 2026',
          format: {
            type: 'percent',
            decimals: 1,
          },
          visible: true,
          sortable: true,
        },
        {
          key: 'visibilityDelta',
          role: 'delta',
          label: 'Delta',
          format: {
            type: 'percent',
            decimals: 1,
          },
          visible: false,
          sortable: true,
        },
      ],
    },
    {
      key: 'avgPosition',
      label: 'Avg. Position',
      description: 'Average position',
      format: {
        type: 'number',
        decimals: 1,
      },
      visible: false,
      sortable: true,
      placeholder: '-',
      subColumns: [
        {
          key: 'avgPosition',
          role: 'current',
          label: 'October 13 – November 11, 2026',
          format: {
            type: 'number',
            decimals: 1,
          },
          visible: true,
          sortable: true,
        },
        {
          key: 'avgPositionComparison',
          role: 'comparison',
          label: 'September 13 – October 12, 2026',
          format: {
            type: 'number',
            decimals: 1,
          },
          visible: true,
          sortable: true,
        },
        {
          key: 'avgPositionDelta',
          role: 'delta',
          label: 'Delta',
          format: {
            type: 'number',
            decimals: 1,
          },
          visible: false,
          sortable: true,
        },
      ],
    },
  ],
  defaultSort: {
    sortBy: 'mentions',
    sortDirection: 'desc',
  },
  sort: {
    sortBy: 'mentions',
    sortDirection: 'desc',
  },
  pageSizes: [
    10,
    20,
    50,
    100,
  ],
  defaultPageSize: 10,
  maxResults: 1000,
  rows: [
    {
      tag: 'origin',
      label: 'origin',
      path: [
        'origin',
      ],
      parentTag: null,
      depth: 1,
      childCount: 0,
      mentions: 14784,
      mentionsComparison: 12868,
      mentionsDelta: 1916,
      avgPosition: 1.5617867601067141,
      avgPositionComparison: 1.6105031505437104,
      avgPositionDelta: -0.04871639043699627,
      shareOfVoice: 0.24142724425651568,
      shareOfVoiceComparison: 0.24158716855665147,
      shareOfVoiceDelta: -0.00015992430013578307,
      visibility: 0.3854014598540146,
      visibilityComparison: 0.3643364761176704,
      visibilityDelta: 0.02106498373634419,
      prompts: 38360,
      promptsComparison: 35319,
      promptsDelta: 3041,
    },
  ],
  page: {
    limit: 10,
    offset: 0,
    hasMore: true,
    nextOffset: 3,
    total: 6,
  },
};

const productRankings = {
  id: 'productRankings',
  title: 'Product Rankings',
  description: 'Performance of all mentioned products of the selected brand, with changes over time.',
  window: {
    current: {
      startDate: '2026-10-13',
      endDate: '2026-11-11',
    },
    comparison: {
      startDate: '2026-09-13',
      endDate: '2026-10-12',
    },
  },
  appliedFilters: {
    brands: [
      'Example Brand',
    ],
    models: [
      'search-gpt',
    ],
    tags: [],
  },
  ignoredFilters: [],
  columns: [
    {
      key: 'product',
      label: 'Product',
      description: 'Click to see details',
      format: {
        type: 'link',
      },
      visible: true,
      sortable: false,
      placeholder: null,
    },
    {
      key: 'mentions',
      label: 'Mentions',
      description: 'Total responses with mentions over the selected period',
      format: {
        type: 'number',
        decimals: null,
      },
      visible: true,
      sortable: true,
      placeholder: '-',
      subColumns: [
        {
          key: 'mentions',
          role: 'current',
          label: 'October 13 – November 11, 2026',
          format: {
            type: 'number',
            decimals: null,
          },
          visible: true,
          sortable: true,
        },
        {
          key: 'mentionsComparison',
          role: 'comparison',
          label: 'September 13 – October 12, 2026',
          format: {
            type: 'number',
            decimals: null,
          },
          visible: true,
          sortable: true,
        },
        {
          key: 'mentionsDelta',
          role: 'delta',
          label: 'Delta',
          format: {
            type: 'number',
            decimals: null,
          },
          visible: true,
          sortable: true,
        },
      ],
    },
    {
      key: 'avgPosition',
      label: 'Avg. Position',
      description: 'Average position',
      format: {
        type: 'number',
        decimals: 1,
      },
      visible: false,
      sortable: true,
      placeholder: '-',
      subColumns: [
        {
          key: 'avgPosition',
          role: 'current',
          label: 'October 13 – November 11, 2026',
          format: {
            type: 'number',
            decimals: 1,
          },
          visible: true,
          sortable: true,
        },
        {
          key: 'avgPositionComparison',
          role: 'comparison',
          label: 'September 13 – October 12, 2026',
          format: {
            type: 'number',
            decimals: 1,
          },
          visible: true,
          sortable: true,
        },
        {
          key: 'avgPositionDelta',
          role: 'delta',
          label: 'Delta',
          format: {
            type: 'number',
            decimals: 1,
          },
          visible: false,
          sortable: true,
        },
      ],
    },
    {
      key: 'shareOfVoice',
      label: 'Share of Voice',
      description: 'Average daily brand SoV',
      format: {
        type: 'percent',
        decimals: 1,
      },
      visible: true,
      sortable: true,
      placeholder: '-',
      subColumns: [
        {
          key: 'shareOfVoice',
          role: 'current',
          label: 'October 13 – November 11, 2026',
          format: {
            type: 'percent',
            decimals: 1,
          },
          visible: true,
          sortable: true,
        },
        {
          key: 'shareOfVoiceComparison',
          role: 'comparison',
          label: 'September 13 – October 12, 2026',
          format: {
            type: 'percent',
            decimals: 1,
          },
          visible: true,
          sortable: true,
        },
        {
          key: 'shareOfVoiceDelta',
          role: 'delta',
          label: 'Delta',
          format: {
            type: 'percent',
            decimals: 1,
          },
          visible: false,
          sortable: true,
        },
      ],
    },
    {
      key: 'visibility',
      label: 'Visibility',
      description: 'Average daily brand Visibility',
      format: {
        type: 'percent',
        decimals: 1,
      },
      visible: false,
      sortable: true,
      placeholder: '-',
      subColumns: [
        {
          key: 'visibility',
          role: 'current',
          label: 'October 13 – November 11, 2026',
          format: {
            type: 'percent',
            decimals: 1,
          },
          visible: true,
          sortable: true,
        },
        {
          key: 'visibilityComparison',
          role: 'comparison',
          label: 'September 13 – October 12, 2026',
          format: {
            type: 'percent',
            decimals: 1,
          },
          visible: true,
          sortable: true,
        },
        {
          key: 'visibilityDelta',
          role: 'delta',
          label: 'Delta',
          format: {
            type: 'percent',
            decimals: 1,
          },
          visible: false,
          sortable: true,
        },
      ],
    },
    {
      key: 'prompts',
      label: 'Prompts',
      description: 'Total Prompts with responses',
      format: {
        type: 'number',
        decimals: null,
      },
      visible: false,
      sortable: true,
      placeholder: '-',
      subColumns: [
        {
          key: 'prompts',
          role: 'current',
          label: 'October 13 – November 11, 2026',
          format: {
            type: 'number',
            decimals: null,
          },
          visible: true,
          sortable: true,
        },
        {
          key: 'promptsComparison',
          role: 'comparison',
          label: 'September 13 – October 12, 2026',
          format: {
            type: 'number',
            decimals: null,
          },
          visible: true,
          sortable: true,
        },
        {
          key: 'promptsDelta',
          role: 'delta',
          label: 'Delta',
          format: {
            type: 'number',
            decimals: null,
          },
          visible: false,
          sortable: true,
        },
      ],
    },
  ],
  defaultSort: {
    sortBy: 'mentions',
    sortDirection: 'desc',
  },
  sort: {
    sortBy: 'mentions',
    sortDirection: 'desc',
  },
  pageSizes: [
    20,
    50,
    100,
  ],
  defaultPageSize: 10,
  maxResults: 1000,
  rows: [
    {
      product: 'Example Brand',
      mentions: 3309,
      mentionsComparison: 2620,
      mentionsDelta: 689,
      avgPosition: 1.730810241804275,
      avgPositionComparison: 1.6859287781721364,
      avgPositionDelta: 0.04488146363213863,
      shareOfVoice: 0.0485237184468323,
      shareOfVoiceComparison: 0.04230289325897622,
      shareOfVoiceDelta: 0.006220825187856084,
      visibility: 0.08626173096976017,
      visibilityComparison: 0.0741810357031626,
      visibilityDelta: 0.012080695266597566,
      prompts: 38360,
      promptsComparison: 35319,
      promptsDelta: 3041,
    },
  ],
  page: {
    limit: 10,
    offset: 0,
    hasMore: true,
    nextOffset: 3,
  },
};

const queryFanOuts = {
  id: 'queryFanOuts',
  title: 'Query Fan-Outs',
  description: 'Subqueries Perplexity uses to form the response. Shown regardless of the selected model as long as Perplexity model is added to the project',
  window: {
    current: {
      startDate: '2026-10-13',
      endDate: '2026-11-11',
    },
    comparison: {
      startDate: '2026-09-13',
      endDate: '2026-10-12',
    },
  },
  appliedFilters: {
    tags: [],
  },
  ignoredFilters: [],
  columns: [
    {
      key: 'promptQuery',
      label: 'Prompt / Query',
      description: '',
      format: {
        type: 'hierarchy',
      },
      visible: true,
      sortable: true,
      placeholder: null,
    },
    {
      key: 'fanouts',
      label: 'Queries / Fanouts',
      description: 'Amount of different queries per prompt / Days on which the query was used',
      format: {
        type: 'number',
        decimals: 0,
      },
      visible: true,
      sortable: true,
      placeholder: null,
    },
  ],
  defaultSort: {
    sortBy: 'fanouts',
    sortDirection: 'desc',
  },
  sort: {
    sortBy: 'fanouts',
    sortDirection: 'desc',
  },
  pageSizes: [
    20,
    50,
    100,
  ],
  defaultPageSize: 10,
  maxResults: 1000,
  rows: [
    {
      promptQuery: 'Which sofa brands offer modular sectionals?',
      fanouts: 180,
    },
  ],
  page: {
    limit: 10,
    offset: 0,
    hasMore: true,
    nextOffset: 3,
    total: 30,
  },
  truncated: false,
};

export const AI_RANKINGS_CONTRACT_SAMPLES = {
  kpis,
  historicalTrend,
  promptRankings,
  tagsOverview,
  tagsOverviewChild: {
    ...tagsOverview,
    parentTag: 'category__Comfort & Casual Seating',
    rows: [
      {
        tag: 'category__Comfort & Casual Seating__Gaming Seating',
        label: 'Gaming Seating',
        path: [
          'category',
          'Comfort & Casual Seating',
          'Gaming Seating',
        ],
        parentTag: 'category__Comfort & Casual Seating',
        depth: 3,
        childCount: 0,
        mentions: 1,
        mentionsComparison: 6,
        mentionsDelta: -5,
        avgPosition: 1,
        avgPositionComparison: 1,
        avgPositionDelta: 0,
        shareOfVoice: 0.0012177121771217712,
        shareOfVoiceComparison: 0.007306273062730627,
        shareOfVoiceDelta: -0.006088560885608856,
        visibility: 0.016666666666666666,
        visibilityComparison: 0.1,
        visibilityDelta: -0.08333333333333334,
        prompts: 60,
        promptsComparison: 60,
        promptsDelta: 0,
      },
    ],
    page: {
      limit: 10,
      offset: 0,
      hasMore: false,
      total: 2,
    },
  },
  productRankings,
  queryFanOuts,
  queryFanOutsTruncated: { ...queryFanOuts, truncated: true },
  queryFanOutsPrompt: {
    ...queryFanOuts,
    prompt: {
      promptQuery: 'Which sofa brands offer modular sectionals?',
      fanouts: 180,
    },
    rows: [
      {
        promptQuery: 'modular sectional sofa brands',
        prompt: 'Which sofa brands offer modular sectionals?',
        query: 'modular sectional sofa brands',
        fanouts: 6,
      },
    ],
    page: {
      limit: 10,
      offset: 0,
      hasMore: true,
      nextOffset: 3,
      total: 24,
    },
  },
  dashboard: {
    window: kpis.window,
    sections: [
      ...kpis.sections,
      historicalTrend,
      promptRankings,
      tagsOverview,
      productRankings,
      null,
    ],
    partial: true,
    errors: [{ sectionId: 'queryFanOuts', code: 'upstreamTimeout' }],
  },
};
