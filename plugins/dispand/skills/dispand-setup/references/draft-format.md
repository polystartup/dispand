# The draft's format

A draft is one JSON object: the business it is for, then its tables, tools, agents and
triggers, each named by its `name` and naming the others by theirs. Each name resolves inside
the draft, or is a catalog entry as `catalog:<id>` ([tool-catalog.md](tool-catalog.md)). A draft
holds at most 64 KiB as JSON, and the changes Stem maps it to at most 60
items and 64 KiB: they repeat what the draft names, so keep a draft well under its own
limit.

Its JSON Schema:

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "type": "object",
  "properties": {
    "business": {
      "type": "string",
      "minLength": 1,
      "maxLength": 100
    },
    "tables": {
      "default": [],
      "maxItems": 60,
      "type": "array",
      "items": {
        "type": "object",
        "properties": {
          "name": {
            "type": "string",
            "minLength": 1,
            "maxLength": 100
          },
          "primitive": {
            "type": "boolean"
          },
          "fields": {
            "default": [],
            "maxItems": 200,
            "type": "array",
            "items": {
              "type": "object",
              "properties": {
                "name": {
                  "type": "string",
                  "minLength": 1,
                  "maxLength": 100
                },
                "type": {
                  "type": "string",
                  "enum": [
                    "text",
                    "long-text",
                    "number",
                    "checkbox",
                    "date",
                    "url",
                    "attachment",
                    "single-select",
                    "reference"
                  ]
                },
                "choices": {
                  "maxItems": 100,
                  "type": "array",
                  "items": {
                    "type": "object",
                    "properties": {
                      "id": {
                        "type": "string",
                        "pattern": "^[A-Za-z0-9_-]{1,64}$"
                      },
                      "label": {
                        "type": "string",
                        "minLength": 1,
                        "maxLength": 100
                      }
                    },
                    "required": [
                      "id",
                      "label"
                    ]
                  }
                },
                "references": {
                  "type": "string",
                  "minLength": 1,
                  "maxLength": 100
                }
              },
              "required": [
                "name",
                "type"
              ],
              "additionalProperties": false
            }
          },
          "parent": {
            "type": "object",
            "properties": {
              "field": {
                "type": "string",
                "minLength": 1,
                "maxLength": 100
              },
              "required": {
                "type": "boolean"
              }
            },
            "required": [
              "field",
              "required"
            ],
            "additionalProperties": false
          }
        },
        "required": [
          "name",
          "primitive"
        ],
        "additionalProperties": false
      }
    },
    "tools": {
      "default": [],
      "maxItems": 60,
      "type": "array",
      "items": {
        "type": "object",
        "properties": {
          "name": {
            "type": "string",
            "minLength": 1,
            "maxLength": 100
          },
          "url": {
            "type": "string",
            "maxLength": 2000,
            "format": "uri"
          },
          "transport": {
            "type": "string",
            "enum": [
              "streamable-http",
              "sse"
            ]
          }
        },
        "required": [
          "name",
          "url",
          "transport"
        ],
        "additionalProperties": false
      }
    },
    "agents": {
      "maxItems": 60,
      "type": "array",
      "items": {
        "type": "object",
        "properties": {
          "name": {
            "type": "string",
            "minLength": 1,
            "maxLength": 100
          },
          "bundles": {
            "maxItems": 2,
            "type": "array",
            "items": {
              "type": "string",
              "enum": [
                "data",
                "configure"
              ]
            }
          },
          "selfLearning": {
            "maxItems": 3,
            "type": "array",
            "items": {
              "type": "string",
              "enum": [
                "agent",
                "data",
                "workspace"
              ]
            }
          },
          "consultMode": {
            "type": "string",
            "enum": [
              "disabled",
              "auto",
              "whitelist"
            ]
          },
          "escalateMode": {
            "type": "string",
            "enum": [
              "disabled",
              "auto",
              "whitelist"
            ]
          },
          "preferAgents": {
            "type": "boolean"
          },
          "description": {
            "default": "",
            "type": "string",
            "maxLength": 2000
          },
          "harness": {
            "type": "string",
            "enum": [
              "cli",
              "cloud"
            ]
          },
          "tools": {
            "default": [],
            "maxItems": 100,
            "type": "array",
            "items": {
              "type": "string",
              "minLength": 1,
              "maxLength": 100
            }
          },
          "tables": {
            "anyOf": [
              {
                "type": "string",
                "const": "all"
              },
              {
                "maxItems": 100,
                "type": "array",
                "items": {
                  "type": "string",
                  "minLength": 1,
                  "maxLength": 100
                }
              }
            ]
          },
          "consults": {
            "default": [],
            "maxItems": 50,
            "type": "array",
            "items": {
              "type": "object",
              "properties": {
                "agent": {
                  "type": "string",
                  "minLength": 1,
                  "maxLength": 100
                },
                "ask": {
                  "type": "boolean"
                }
              },
              "required": [
                "agent"
              ],
              "additionalProperties": false
            }
          },
          "systemPrompt": {
            "type": "string",
            "maxLength": 100000
          }
        },
        "required": [
          "name",
          "systemPrompt"
        ],
        "additionalProperties": false
      }
    },
    "triggers": {
      "default": [],
      "maxItems": 60,
      "type": "array",
      "items": {
        "type": "object",
        "properties": {
          "name": {
            "type": "string",
            "minLength": 1,
            "maxLength": 100
          },
          "instructions": {
            "default": "",
            "type": "string",
            "maxLength": 100000
          },
          "concurrency": {
            "default": "parallel",
            "type": "string",
            "enum": [
              "parallel",
              "one-at-a-time"
            ]
          },
          "rateCap": {
            "default": 60,
            "type": "integer",
            "minimum": 1,
            "maximum": 1000
          },
          "agent": {
            "type": "string",
            "minLength": 1,
            "maxLength": 100
          },
          "config": {
            "anyOf": [
              {
                "type": "object",
                "properties": {
                  "kind": {
                    "type": "string",
                    "const": "manual"
                  },
                  "placement": {
                    "type": "string",
                    "enum": [
                      "chat",
                      "button"
                    ]
                  }
                },
                "required": [
                  "kind",
                  "placement"
                ],
                "additionalProperties": false
              },
              {
                "type": "object",
                "properties": {
                  "kind": {
                    "type": "string",
                    "const": "schedule"
                  },
                  "cron": {
                    "type": "string",
                    "maxLength": 100
                  },
                  "timezone": {
                    "type": "string",
                    "maxLength": 100
                  }
                },
                "required": [
                  "kind",
                  "cron",
                  "timezone"
                ],
                "additionalProperties": false
              },
              {
                "type": "object",
                "properties": {
                  "kind": {
                    "type": "string",
                    "const": "primitive"
                  },
                  "table": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": 100
                  },
                  "operations": {
                    "minItems": 1,
                    "maxItems": 3,
                    "type": "array",
                    "items": {
                      "type": "string",
                      "enum": [
                        "created",
                        "updated",
                        "deleted",
                        "answered",
                        "expired"
                      ]
                    }
                  },
                  "fields": {
                    "minItems": 1,
                    "maxItems": 100,
                    "type": "array",
                    "items": {
                      "type": "string",
                      "minLength": 1,
                      "maxLength": 100
                    }
                  }
                },
                "required": [
                  "kind",
                  "table",
                  "operations"
                ],
                "additionalProperties": false
              },
              {
                "type": "object",
                "properties": {
                  "kind": {
                    "type": "string",
                    "const": "poll"
                  },
                  "action": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": 200
                  },
                  "arguments": {
                    "default": {},
                    "type": "object",
                    "propertyNames": {
                      "type": "string",
                      "maxLength": 200
                    },
                    "additionalProperties": {}
                  },
                  "itemsPath": {
                    "default": "",
                    "type": "string",
                    "maxLength": 200
                  },
                  "idPath": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": 200
                  },
                  "interval": {
                    "default": 300,
                    "type": "integer",
                    "minimum": 60,
                    "maximum": 86400
                  },
                  "continuation": {
                    "type": "object",
                    "properties": {
                      "path": {
                        "type": "string",
                        "minLength": 1,
                        "maxLength": 200
                      },
                      "query": {
                        "type": "string",
                        "minLength": 1,
                        "maxLength": 100
                      },
                      "argument": {
                        "type": "string",
                        "minLength": 1,
                        "maxLength": 200
                      }
                    },
                    "required": [
                      "path",
                      "argument"
                    ]
                  },
                  "server": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": 100
                  },
                  "catalog": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": 100
                  }
                },
                "required": [
                  "kind",
                  "action",
                  "idPath"
                ],
                "additionalProperties": false
              }
            ]
          }
        },
        "required": [
          "name",
          "agent",
          "config"
        ],
        "additionalProperties": false
      }
    }
  },
  "required": [
    "business"
  ],
  "additionalProperties": false
}
```
