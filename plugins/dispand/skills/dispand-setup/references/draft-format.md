# The draft's format

A draft is one JSON object: the business it is for, then its tables, tools, agents, triggers
and workflows, each named by its `name` and naming the others by theirs. Each name resolves inside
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
          },
          "communitySkills": {
            "default": [],
            "maxItems": 20,
            "type": "array",
            "items": {
              "type": "object",
              "properties": {
                "repository": {
                  "type": "string",
                  "pattern": "^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\\/(?!.*\\.git$)[A-Za-z0-9][A-Za-z0-9._-]{0,99}$",
                  "description": "The skill's GitHub repository, as owner/repo"
                },
                "skill": {
                  "type": "string",
                  "pattern": "^[a-z0-9][a-z0-9-]{0,63}$",
                  "description": "The skill's name in that repository"
                }
              },
              "required": [
                "repository",
                "skill"
              ],
              "additionalProperties": false
            }
          },
          "canWait": {
            "description": "false: its Jobs can't wait before going on",
            "type": "boolean",
            "const": false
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
          "enabled": {
            "type": "boolean"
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
                  },
                  "conditions": {
                    "minItems": 1,
                    "maxItems": 5,
                    "type": "array",
                    "items": {
                      "type": "object",
                      "properties": {
                        "fieldId": {
                          "type": "string",
                          "minLength": 1,
                          "maxLength": 100,
                          "description": "The name of a field of the watched table."
                        },
                        "op": {
                          "type": "string",
                          "enum": [
                            "contains",
                            "not-contains",
                            "is",
                            "is-not",
                            "empty",
                            "not-empty",
                            "=",
                            "!=",
                            "<",
                            "<=",
                            ">",
                            ">=",
                            "checked",
                            "unchecked",
                            "before",
                            "after"
                          ]
                        },
                        "value": {
                          "type": "string",
                          "maxLength": 10000
                        }
                      },
                      "required": [
                        "fieldId",
                        "op"
                      ],
                      "additionalProperties": false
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
          },
          "doneWhen": {
            "type": "object",
            "properties": {
              "wroteIn": {
                "type": "string",
                "minLength": 1,
                "maxLength": 100,
                "description": "The name of a table: each Job must add or change at least one row of it."
              },
              "rowMeets": {
                "minItems": 1,
                "maxItems": 5,
                "type": "array",
                "items": {
                  "type": "object",
                  "properties": {
                    "fieldId": {
                      "type": "string",
                      "minLength": 1,
                      "maxLength": 100,
                      "description": "The name of a field of the watched table."
                    },
                    "op": {
                      "type": "string",
                      "enum": [
                        "contains",
                        "not-contains",
                        "is",
                        "is-not",
                        "empty",
                        "not-empty",
                        "=",
                        "!=",
                        "<",
                        "<=",
                        ">",
                        ">=",
                        "checked",
                        "unchecked",
                        "before",
                        "after"
                      ]
                    },
                    "value": {
                      "type": "string",
                      "maxLength": 10000
                    }
                  },
                  "required": [
                    "fieldId",
                    "op"
                  ],
                  "additionalProperties": false
                }
              }
            },
            "additionalProperties": false
          }
        },
        "required": [
          "name",
          "agent",
          "config"
        ],
        "additionalProperties": false
      }
    },
    "workflows": {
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
          "def": {
            "type": "object",
            "properties": {
              "trigger": {
                "oneOf": [
                  {
                    "type": "object",
                    "properties": {
                      "type": {
                        "type": "string",
                        "const": "manual"
                      },
                      "field": {
                        "oneOf": [
                          {
                            "type": "object",
                            "properties": {
                              "id": {
                                "type": "string",
                                "pattern": "^[A-Za-z0-9_-]{1,64}$"
                              },
                              "key": {
                                "type": "string",
                                "pattern": "^[a-z0-9_]{1,64}$"
                              },
                              "type": {
                                "type": "string",
                                "const": "button"
                              },
                              "label": {
                                "type": "string",
                                "maxLength": 100
                              }
                            },
                            "required": [
                              "id",
                              "key",
                              "type",
                              "label"
                            ]
                          },
                          {
                            "type": "object",
                            "properties": {
                              "id": {
                                "type": "string",
                                "pattern": "^[A-Za-z0-9_-]{1,64}$"
                              },
                              "key": {
                                "type": "string",
                                "pattern": "^[a-z0-9_]{1,64}$"
                              },
                              "type": {
                                "type": "string",
                                "const": "chat"
                              },
                              "label": {
                                "type": "string",
                                "maxLength": 100
                              },
                              "agentId": {
                                "type": "string",
                                "minLength": 1,
                                "maxLength": 100,
                                "description": "One of the draft's agents, by name"
                              },
                              "prompt": {
                                "type": "string",
                                "maxLength": 100000
                              }
                            },
                            "required": [
                              "id",
                              "key",
                              "type",
                              "label",
                              "agentId",
                              "prompt"
                            ]
                          }
                        ]
                      }
                    },
                    "required": [
                      "type",
                      "field"
                    ]
                  },
                  {
                    "type": "object",
                    "properties": {
                      "type": {
                        "type": "string",
                        "const": "schedule"
                      },
                      "field": {
                        "type": "object",
                        "properties": {
                          "id": {
                            "type": "string",
                            "pattern": "^[A-Za-z0-9_-]{1,64}$"
                          },
                          "key": {
                            "type": "string",
                            "pattern": "^[a-z0-9_]{1,64}$"
                          },
                          "type": {
                            "type": "string",
                            "const": "schedule"
                          },
                          "label": {
                            "type": "string",
                            "maxLength": 100
                          },
                          "cron": {
                            "type": "string",
                            "maxLength": 100
                          },
                          "timezone": {
                            "type": "string",
                            "maxLength": 64
                          }
                        },
                        "required": [
                          "id",
                          "key",
                          "type",
                          "label",
                          "cron",
                          "timezone"
                        ]
                      }
                    },
                    "required": [
                      "type",
                      "field"
                    ]
                  }
                ]
              },
              "steps": {
                "maxItems": 50,
                "type": "array",
                "items": {
                  "oneOf": [
                    {
                      "type": "object",
                      "properties": {
                        "id": {
                          "type": "string",
                          "pattern": "^[A-Za-z0-9_-]{1,64}$"
                        },
                        "key": {
                          "type": "string",
                          "pattern": "^[a-z0-9_]{1,64}$"
                        },
                        "type": {
                          "type": "string",
                          "const": "agent"
                        },
                        "name": {
                          "type": "string",
                          "maxLength": 100
                        },
                        "agentId": {
                          "type": "string",
                          "minLength": 1,
                          "maxLength": 100,
                          "description": "One of the draft's agents, by name"
                        },
                        "prompt": {
                          "type": "string",
                          "maxLength": 100000
                        },
                        "loopId": {
                          "type": "string",
                          "pattern": "^[A-Za-z0-9_-]{1,64}$"
                        }
                      },
                      "required": [
                        "id",
                        "key",
                        "type",
                        "name",
                        "agentId",
                        "prompt"
                      ]
                    },
                    {
                      "type": "object",
                      "properties": {
                        "id": {
                          "type": "string",
                          "pattern": "^[A-Za-z0-9_-]{1,64}$"
                        },
                        "key": {
                          "type": "string",
                          "pattern": "^[a-z0-9_]{1,64}$"
                        },
                        "type": {
                          "type": "string",
                          "const": "condition"
                        },
                        "name": {
                          "type": "string",
                          "maxLength": 100
                        },
                        "value": {
                          "anyOf": [
                            {
                              "type": "object",
                              "properties": {
                                "type": {
                                  "type": "string",
                                  "const": "output"
                                },
                                "nodeId": {
                                  "type": "string",
                                  "pattern": "^[A-Za-z0-9_-]{1,64}$"
                                },
                                "name": {
                                  "type": "string",
                                  "maxLength": 200,
                                  "pattern": "^[A-Za-z_][A-Za-z0-9_]{0,63}$"
                                }
                              },
                              "required": [
                                "type",
                                "nodeId",
                                "name"
                              ]
                            },
                            {
                              "type": "null"
                            }
                          ]
                        },
                        "op": {
                          "type": "string",
                          "enum": [
                            "equals",
                            "not_equals",
                            "contains",
                            "not_contains",
                            "is_empty",
                            "is_not_empty",
                            "greater_than",
                            "less_than"
                          ]
                        },
                        "operand": {
                          "type": "string",
                          "maxLength": 1000
                        },
                        "loopId": {
                          "type": "string",
                          "pattern": "^[A-Za-z0-9_-]{1,64}$"
                        }
                      },
                      "required": [
                        "id",
                        "key",
                        "type",
                        "name",
                        "value",
                        "op",
                        "operand"
                      ]
                    },
                    {
                      "type": "object",
                      "properties": {
                        "id": {
                          "type": "string",
                          "pattern": "^[A-Za-z0-9_-]{1,64}$"
                        },
                        "key": {
                          "type": "string",
                          "pattern": "^[a-z0-9_]{1,64}$"
                        },
                        "type": {
                          "type": "string",
                          "const": "loop"
                        },
                        "name": {
                          "type": "string",
                          "maxLength": 100
                        },
                        "list": {
                          "anyOf": [
                            {
                              "type": "object",
                              "properties": {
                                "type": {
                                  "type": "string",
                                  "const": "output"
                                },
                                "nodeId": {
                                  "type": "string",
                                  "pattern": "^[A-Za-z0-9_-]{1,64}$"
                                },
                                "name": {
                                  "type": "string",
                                  "maxLength": 200,
                                  "pattern": "^[A-Za-z_][A-Za-z0-9_]{0,63}$"
                                }
                              },
                              "required": [
                                "type",
                                "nodeId",
                                "name"
                              ]
                            },
                            {
                              "type": "null"
                            }
                          ]
                        },
                        "maxIterations": {
                          "type": "integer",
                          "minimum": 1,
                          "maximum": 100
                        },
                        "loopId": {
                          "type": "string",
                          "pattern": "^[A-Za-z0-9_-]{1,64}$"
                        }
                      },
                      "required": [
                        "id",
                        "key",
                        "type",
                        "name",
                        "list",
                        "maxIterations"
                      ]
                    },
                    {
                      "oneOf": [
                        {
                          "type": "object",
                          "properties": {
                            "id": {
                              "type": "string",
                              "pattern": "^[A-Za-z0-9_-]{1,64}$"
                            },
                            "key": {
                              "type": "string",
                              "pattern": "^[a-z0-9_]{1,64}$"
                            },
                            "type": {
                              "type": "string",
                              "const": "data"
                            },
                            "name": {
                              "type": "string",
                              "maxLength": 100
                            },
                            "tableId": {
                              "type": "string",
                              "minLength": 1,
                              "maxLength": 100,
                              "description": "One of the draft's tables, by name"
                            },
                            "loopId": {
                              "type": "string",
                              "pattern": "^[A-Za-z0-9_-]{1,64}$"
                            },
                            "action": {
                              "type": "string",
                              "const": "create-row"
                            },
                            "inputs": {
                              "maxItems": 200,
                              "type": "array",
                              "items": {
                                "type": "object",
                                "properties": {
                                  "fieldId": {
                                    "type": "string",
                                    "minLength": 1,
                                    "maxLength": 100,
                                    "description": "A field of the step's table, by name"
                                  },
                                  "source": {
                                    "oneOf": [
                                      {
                                        "type": "object",
                                        "properties": {
                                          "type": {
                                            "type": "string",
                                            "const": "value"
                                          },
                                          "value": {
                                            "type": "string",
                                            "maxLength": 10000
                                          }
                                        },
                                        "required": [
                                          "type",
                                          "value"
                                        ]
                                      },
                                      {
                                        "type": "object",
                                        "properties": {
                                          "type": {
                                            "type": "string",
                                            "const": "output"
                                          },
                                          "nodeId": {
                                            "type": "string",
                                            "pattern": "^[A-Za-z0-9_-]{1,64}$"
                                          },
                                          "name": {
                                            "type": "string",
                                            "maxLength": 200,
                                            "pattern": "^[A-Za-z_][A-Za-z0-9_]{0,63}$"
                                          }
                                        },
                                        "required": [
                                          "type",
                                          "nodeId",
                                          "name"
                                        ]
                                      }
                                    ]
                                  }
                                },
                                "required": [
                                  "fieldId",
                                  "source"
                                ]
                              }
                            }
                          },
                          "required": [
                            "id",
                            "key",
                            "type",
                            "name",
                            "tableId",
                            "action",
                            "inputs"
                          ]
                        },
                        {
                          "type": "object",
                          "properties": {
                            "id": {
                              "type": "string",
                              "pattern": "^[A-Za-z0-9_-]{1,64}$"
                            },
                            "key": {
                              "type": "string",
                              "pattern": "^[a-z0-9_]{1,64}$"
                            },
                            "type": {
                              "type": "string",
                              "const": "data"
                            },
                            "name": {
                              "type": "string",
                              "maxLength": 100
                            },
                            "tableId": {
                              "type": "string",
                              "minLength": 1,
                              "maxLength": 100,
                              "description": "One of the draft's tables, by name"
                            },
                            "loopId": {
                              "type": "string",
                              "pattern": "^[A-Za-z0-9_-]{1,64}$"
                            },
                            "action": {
                              "type": "string",
                              "const": "update-row"
                            },
                            "rowId": {
                              "oneOf": [
                                {
                                  "type": "object",
                                  "properties": {
                                    "type": {
                                      "type": "string",
                                      "const": "value"
                                    },
                                    "value": {
                                      "type": "string",
                                      "maxLength": 10000
                                    }
                                  },
                                  "required": [
                                    "type",
                                    "value"
                                  ]
                                },
                                {
                                  "type": "object",
                                  "properties": {
                                    "type": {
                                      "type": "string",
                                      "const": "output"
                                    },
                                    "nodeId": {
                                      "type": "string",
                                      "pattern": "^[A-Za-z0-9_-]{1,64}$"
                                    },
                                    "name": {
                                      "type": "string",
                                      "maxLength": 200,
                                      "pattern": "^[A-Za-z_][A-Za-z0-9_]{0,63}$"
                                    }
                                  },
                                  "required": [
                                    "type",
                                    "nodeId",
                                    "name"
                                  ]
                                }
                              ]
                            },
                            "inputs": {
                              "maxItems": 200,
                              "type": "array",
                              "items": {
                                "type": "object",
                                "properties": {
                                  "fieldId": {
                                    "type": "string",
                                    "minLength": 1,
                                    "maxLength": 100,
                                    "description": "A field of the step's table, by name"
                                  },
                                  "source": {
                                    "oneOf": [
                                      {
                                        "type": "object",
                                        "properties": {
                                          "type": {
                                            "type": "string",
                                            "const": "value"
                                          },
                                          "value": {
                                            "type": "string",
                                            "maxLength": 10000
                                          }
                                        },
                                        "required": [
                                          "type",
                                          "value"
                                        ]
                                      },
                                      {
                                        "type": "object",
                                        "properties": {
                                          "type": {
                                            "type": "string",
                                            "const": "output"
                                          },
                                          "nodeId": {
                                            "type": "string",
                                            "pattern": "^[A-Za-z0-9_-]{1,64}$"
                                          },
                                          "name": {
                                            "type": "string",
                                            "maxLength": 200,
                                            "pattern": "^[A-Za-z_][A-Za-z0-9_]{0,63}$"
                                          }
                                        },
                                        "required": [
                                          "type",
                                          "nodeId",
                                          "name"
                                        ]
                                      }
                                    ]
                                  }
                                },
                                "required": [
                                  "fieldId",
                                  "source"
                                ]
                              }
                            }
                          },
                          "required": [
                            "id",
                            "key",
                            "type",
                            "name",
                            "tableId",
                            "action",
                            "rowId",
                            "inputs"
                          ]
                        },
                        {
                          "type": "object",
                          "properties": {
                            "id": {
                              "type": "string",
                              "pattern": "^[A-Za-z0-9_-]{1,64}$"
                            },
                            "key": {
                              "type": "string",
                              "pattern": "^[a-z0-9_]{1,64}$"
                            },
                            "type": {
                              "type": "string",
                              "const": "data"
                            },
                            "name": {
                              "type": "string",
                              "maxLength": 100
                            },
                            "tableId": {
                              "type": "string",
                              "minLength": 1,
                              "maxLength": 100,
                              "description": "One of the draft's tables, by name"
                            },
                            "loopId": {
                              "type": "string",
                              "pattern": "^[A-Za-z0-9_-]{1,64}$"
                            },
                            "action": {
                              "type": "string",
                              "const": "find-rows"
                            },
                            "filters": {
                              "maxItems": 20,
                              "type": "array",
                              "items": {
                                "type": "object",
                                "properties": {
                                  "fieldId": {
                                    "type": "string",
                                    "minLength": 1,
                                    "maxLength": 100,
                                    "description": "A field of the step's table, by name"
                                  },
                                  "op": {
                                    "type": "string",
                                    "enum": [
                                      "contains",
                                      "not-contains",
                                      "is",
                                      "is-not",
                                      "empty",
                                      "not-empty",
                                      "=",
                                      "!=",
                                      "<",
                                      "<=",
                                      ">",
                                      ">=",
                                      "checked",
                                      "unchecked",
                                      "before",
                                      "after"
                                    ]
                                  },
                                  "value": {
                                    "oneOf": [
                                      {
                                        "type": "object",
                                        "properties": {
                                          "type": {
                                            "type": "string",
                                            "const": "value"
                                          },
                                          "value": {
                                            "type": "string",
                                            "maxLength": 10000
                                          }
                                        },
                                        "required": [
                                          "type",
                                          "value"
                                        ]
                                      },
                                      {
                                        "type": "object",
                                        "properties": {
                                          "type": {
                                            "type": "string",
                                            "const": "output"
                                          },
                                          "nodeId": {
                                            "type": "string",
                                            "pattern": "^[A-Za-z0-9_-]{1,64}$"
                                          },
                                          "name": {
                                            "type": "string",
                                            "maxLength": 200,
                                            "pattern": "^[A-Za-z_][A-Za-z0-9_]{0,63}$"
                                          }
                                        },
                                        "required": [
                                          "type",
                                          "nodeId",
                                          "name"
                                        ]
                                      }
                                    ]
                                  }
                                },
                                "required": [
                                  "fieldId",
                                  "op"
                                ]
                              }
                            },
                            "limit": {
                              "default": 20,
                              "type": "integer",
                              "minimum": 1,
                              "maximum": 100
                            }
                          },
                          "required": [
                            "id",
                            "key",
                            "type",
                            "name",
                            "tableId",
                            "action",
                            "filters"
                          ]
                        }
                      ]
                    },
                    {
                      "type": "object",
                      "properties": {
                        "id": {
                          "type": "string",
                          "pattern": "^[A-Za-z0-9_-]{1,64}$"
                        },
                        "key": {
                          "type": "string",
                          "pattern": "^[a-z0-9_]{1,64}$"
                        },
                        "type": {
                          "type": "string",
                          "const": "tool"
                        },
                        "name": {
                          "type": "string",
                          "maxLength": 100
                        },
                        "toolId": {
                          "type": "string",
                          "minLength": 1,
                          "maxLength": 100,
                          "description": "One of the draft's tools by name, or catalog:<id>"
                        },
                        "action": {
                          "type": "string",
                          "maxLength": 200
                        },
                        "inputs": {
                          "maxItems": 100,
                          "type": "array",
                          "items": {
                            "type": "object",
                            "properties": {
                              "param": {
                                "type": "string",
                                "minLength": 1,
                                "maxLength": 200
                              },
                              "source": {
                                "oneOf": [
                                  {
                                    "type": "object",
                                    "properties": {
                                      "type": {
                                        "type": "string",
                                        "const": "value"
                                      },
                                      "value": {
                                        "type": "string",
                                        "maxLength": 10000
                                      }
                                    },
                                    "required": [
                                      "type",
                                      "value"
                                    ]
                                  },
                                  {
                                    "type": "object",
                                    "properties": {
                                      "type": {
                                        "type": "string",
                                        "const": "output"
                                      },
                                      "nodeId": {
                                        "type": "string",
                                        "pattern": "^[A-Za-z0-9_-]{1,64}$"
                                      },
                                      "name": {
                                        "type": "string",
                                        "maxLength": 200,
                                        "pattern": "^[A-Za-z_][A-Za-z0-9_]{0,63}$"
                                      }
                                    },
                                    "required": [
                                      "type",
                                      "nodeId",
                                      "name"
                                    ]
                                  }
                                ]
                              }
                            },
                            "required": [
                              "param",
                              "source"
                            ]
                          }
                        },
                        "loopId": {
                          "type": "string",
                          "pattern": "^[A-Za-z0-9_-]{1,64}$"
                        }
                      },
                      "required": [
                        "id",
                        "key",
                        "type",
                        "name",
                        "toolId",
                        "action",
                        "inputs"
                      ]
                    }
                  ]
                }
              },
              "edges": {
                "maxItems": 200,
                "type": "array",
                "items": {
                  "type": "object",
                  "properties": {
                    "from": {
                      "type": "string",
                      "pattern": "^[A-Za-z0-9_-]{1,64}$"
                    },
                    "to": {
                      "type": "string",
                      "pattern": "^[A-Za-z0-9_-]{1,64}$"
                    },
                    "branch": {
                      "type": "string",
                      "enum": [
                        "then",
                        "else"
                      ]
                    }
                  },
                  "required": [
                    "from",
                    "to"
                  ]
                }
              }
            },
            "required": [
              "trigger",
              "steps",
              "edges"
            ]
          },
          "enabled": {
            "description": "false: its schedule starts paused, until a person resumes it. Left out, it is on",
            "type": "boolean"
          }
        },
        "required": [
          "name",
          "def"
        ],
        "additionalProperties": false
      }
    },
    "pages": {
      "default": [],
      "maxItems": 50,
      "type": "array",
      "items": {
        "type": "object",
        "properties": {
          "title": {
            "type": "string",
            "minLength": 1,
            "maxLength": 100,
            "description": "Its name in the sidebar"
          },
          "purpose": {
            "type": "string",
            "minLength": 1,
            "maxLength": 2000,
            "description": "What it is for and who uses it, from which Stem writes its code"
          },
          "tables": {
            "default": [],
            "description": "The draft's tables it shows",
            "maxItems": 100,
            "type": "array",
            "items": {
              "type": "string",
              "minLength": 1,
              "maxLength": 100,
              "description": "One of the draft's tables, by name"
            }
          },
          "powers": {
            "default": {},
            "description": "What its code may do, each on the tables it needs and no more: a power left out is one it doesn't have",
            "type": "object",
            "properties": {
              "read": {
                "description": "The tables whose rows it reads",
                "minItems": 1,
                "maxItems": 100,
                "type": "array",
                "items": {
                  "type": "string",
                  "minLength": 1,
                  "maxLength": 100,
                  "description": "One of the draft's tables, by name"
                }
              },
              "addRows": {
                "description": "The tables it adds rows to",
                "minItems": 1,
                "maxItems": 100,
                "type": "array",
                "items": {
                  "type": "string",
                  "minLength": 1,
                  "maxLength": 100,
                  "description": "One of the draft's tables, by name"
                }
              },
              "changeRows": {
                "description": "The tables whose rows it changes",
                "minItems": 1,
                "maxItems": 100,
                "type": "array",
                "items": {
                  "type": "string",
                  "minLength": 1,
                  "maxLength": 100,
                  "description": "One of the draft's tables, by name"
                }
              },
              "deleteRows": {
                "description": "The tables whose rows it deletes, and every table with a reference field to one of them, whose cells it clears",
                "minItems": 1,
                "maxItems": 100,
                "type": "array",
                "items": {
                  "type": "string",
                  "minLength": 1,
                  "maxLength": 100,
                  "description": "One of the draft's tables, by name"
                }
              },
              "changeTables": {
                "description": "The tables it renames and whose fields it adds, changes and deletes",
                "minItems": 1,
                "maxItems": 100,
                "type": "array",
                "items": {
                  "type": "string",
                  "minLength": 1,
                  "maxLength": 100,
                  "description": "One of the draft's tables, by name"
                }
              },
              "deleteTables": {
                "description": "The tables it deletes with all their rows",
                "minItems": 1,
                "maxItems": 100,
                "type": "array",
                "items": {
                  "type": "string",
                  "minLength": 1,
                  "maxLength": 100,
                  "description": "One of the draft's tables, by name"
                }
              }
            },
            "additionalProperties": false
          }
        },
        "required": [
          "title",
          "purpose"
        ],
        "additionalProperties": false
      }
    },
    "notes": {
      "description": "What whoever approves it should know or do themselves once it is in, a sentence each: shown on its approval card",
      "maxItems": 100,
      "type": "array",
      "items": {
        "type": "string",
        "minLength": 1,
        "maxLength": 300
      }
    }
  },
  "required": [
    "business"
  ],
  "additionalProperties": false
}
```
