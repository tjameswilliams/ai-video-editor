use std::fmt;

pub type Result<T> = std::result::Result<T, Error>;

#[derive(Debug)]
pub enum Error {
    /// Another running copy of the app has the library open.
    InUse,
    /// The library was last used by a newer version of the app.
    TooNew,
    /// There is media but no database, so something was moved or deleted.
    DatabaseMissing,
    FolderNotFound,
    ProjectNotFound,
    MediaNotFound,
    GuideNotFound,
    GraphicNotFound,
    EmptyName,
    NameTaken,
    FolderInsideItself,
    /// A clip uses a file that is not in the library.
    UnknownFile(String),
    /// The timeline holds a value that would not survive being saved.
    Unsavable,
    /// The chat holds something that this version of the app does not know.
    UnreadableChat,
    /// The edit itself failed. Nothing was saved.
    Rejected(Box<dyn std::error::Error + Send + Sync>),
    Database(rusqlite::Error),
    File(std::io::Error),
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InUse => f.write_str("This library is already open"),
            Self::TooNew => f.write_str(
                "This library was made by a newer version of the app. Update to open it",
            ),
            Self::DatabaseMissing => {
                f.write_str("This library has media but its database is missing")
            }
            Self::FolderNotFound => f.write_str("Folder not found"),
            Self::ProjectNotFound => f.write_str("Project not found"),
            Self::MediaNotFound => f.write_str("Media not found"),
            Self::GuideNotFound => f.write_str("Style guide not found"),
            Self::GraphicNotFound => f.write_str("Graphic not found"),
            Self::EmptyName => f.write_str("Enter a name"),
            Self::NameTaken => f.write_str("Something else there has this name already"),
            Self::FolderInsideItself => f.write_str("A folder cannot be moved into itself"),
            Self::UnknownFile(name) => write!(f, "The file {name} is not in this library"),
            Self::Unsavable => f.write_str("This change contains a value that cannot be saved"),
            Self::UnreadableChat => f.write_str("The chat of this project could not be read"),
            Self::Rejected(e) => e.fmt(f),
            Self::Database(e) => write!(f, "The library could not be read or saved: {e}"),
            Self::File(e) => write!(f, "A library file could not be read or saved: {e}"),
        }
    }
}

impl std::error::Error for Error {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Rejected(e) => Some(e.as_ref()),
            Self::Database(e) => Some(e),
            Self::File(e) => Some(e),
            _ => None,
        }
    }
}

impl From<rusqlite::Error> for Error {
    fn from(e: rusqlite::Error) -> Self {
        Self::Database(e)
    }
}

impl From<std::io::Error> for Error {
    fn from(e: std::io::Error) -> Self {
        Self::File(e)
    }
}
