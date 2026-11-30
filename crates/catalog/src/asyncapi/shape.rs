//! The accepted AsyncAPI 2.x and 3.0 document shapes, in diagnostic field order.
use super::Rule::{self, *};

pub(super) type Fields = &'static [(&'static str, Rule)];
const REF_FIELDS: Fields = &[("$ref", Required(&LocalRef))];
pub(super) const REFERENCE: Rule = Strict(REF_FIELDS);
const ANY_ARRAY: Rule = List(&Any);
const REFS: Rule = List(&REFERENCE);
pub(super) const MESSAGE2: Rule = ReferenceOr(&Object(&[
    ("messageId", String),
    ("name", String),
    ("title", String),
    ("summary", Text),
    ("description", Text),
    ("contentType", String),
    ("schemaFormat", Format),
    ("payload", Schema),
    ("headers", Schema),
    ("correlationId", Any),
    ("tags", ANY_ARRAY),
    ("externalDocs", Any),
    ("bindings", Any),
    ("examples", Any),
    ("traits", Any),
]));
const OP2: Rule = Object(&[
    ("operationId", String),
    ("summary", Text),
    ("description", Text),
    ("security", Any),
    ("tags", ANY_ARRAY),
    ("externalDocs", Any),
    ("bindings", Any),
    ("traits", Any),
    ("message", OneOfMessage),
]);
const CHANNEL2: Rule = Object(&[
    ("description", Text),
    ("servers", List(&String)),
    ("subscribe", OP2),
    ("publish", OP2),
    ("parameters", Any),
    ("bindings", Any),
]);
const COMPONENTS2: Rule = Object(&[
    ("schemas", Record(&Schema)),
    ("messages", Record(&MESSAGE2)),
    ("servers", Any),
    ("serverVariables", Any),
    ("channels", Any),
    ("securitySchemes", Any),
    ("parameters", Any),
    ("correlationIds", Any),
    ("operationTraits", Any),
    ("messageTraits", Any),
    ("serverBindings", Any),
    ("channelBindings", Any),
    ("operationBindings", Any),
    ("messageBindings", Any),
]);
pub(super) const DOC2: Rule = Object(&[
    ("asyncapi", String),
    ("id", String),
    (
        "info",
        Required(&Object(&[
            ("title", Required(&Name(300))),
            ("version", Required(&Name(100))),
            ("description", Text),
            ("termsOfService", Any),
            ("contact", Any),
            ("license", Any),
        ])),
    ),
    ("servers", Any),
    ("defaultContentType", String),
    ("channels", Required(&Record(&CHANNEL2))),
    ("components", COMPONENTS2),
    ("tags", ANY_ARRAY),
    ("externalDocs", Any),
]);

const PAYLOAD3: Rule = ReferenceOr(&MultiFormat);
const MESSAGE3: Rule = ReferenceOr(&Object(&[
    ("name", String),
    ("title", String),
    ("summary", Text),
    ("description", Text),
    ("contentType", String),
    ("payload", PAYLOAD3),
    ("headers", PAYLOAD3),
    ("correlationId", Any),
    ("tags", ANY_ARRAY),
    ("externalDocs", Any),
    ("bindings", Any),
    ("examples", Any),
    ("traits", Any),
]));
const CHANNEL3: Rule = Object(&[
    ("address", NullableString),
    ("messages", Record(&MESSAGE3)),
    ("title", String),
    ("summary", Text),
    ("description", Text),
    ("servers", REFS),
    ("parameters", Any),
    ("tags", ANY_ARRAY),
    ("externalDocs", Any),
    ("bindings", Any),
]);
const OP3: Rule = Object(&[
    ("action", Required(&Action)),
    ("channel", Required(&REFERENCE)),
    ("title", String),
    ("summary", Text),
    ("description", Text),
    ("security", Any),
    ("tags", ANY_ARRAY),
    ("externalDocs", Any),
    ("bindings", Any),
    ("traits", Any),
    ("messages", REFS),
    ("reply", Any),
]);
const COMPONENTS3: Rule = Object(&[
    ("schemas", Record(&PAYLOAD3)),
    ("messages", Record(&MESSAGE3)),
    ("channels", Record(&ReferenceOr(&CHANNEL3))),
    ("operations", Record(&ReferenceOr(&OP3))),
    ("servers", Any),
    ("serverVariables", Any),
    ("securitySchemes", Any),
    ("parameters", Any),
    ("correlationIds", Any),
    ("replies", Any),
    ("replyAddresses", Any),
    ("externalDocs", Any),
    ("tags", Any),
    ("operationTraits", Any),
    ("messageTraits", Any),
    ("serverBindings", Any),
    ("channelBindings", Any),
    ("operationBindings", Any),
    ("messageBindings", Any),
]);
pub(super) const DOC3: Rule = Object(&[
    ("asyncapi", String),
    ("id", String),
    (
        "info",
        Required(&Object(&[
            ("title", Required(&Name(300))),
            ("version", Required(&Name(100))),
            ("description", Text),
            ("termsOfService", Any),
            ("contact", Any),
            ("license", Any),
            ("tags", ANY_ARRAY),
            ("externalDocs", Any),
        ])),
    ),
    ("servers", Any),
    ("defaultContentType", String),
    ("channels", Record(&CHANNEL3)),
    ("operations", Record(&OP3)),
    ("components", COMPONENTS3),
]);
