How to add items using folders

1) Put photo files in this folder:
   data/photos/

2) Open this file and add entries:
   data/representations.json

Format:
[
  {
    "name": "Example Name",
    "photo": "data/photos/example.jpg"
  }
]

Notes:
- Keep image paths relative, like data/photos/file.jpg
- The site loads this file when there are no saved browser items
